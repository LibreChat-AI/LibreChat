import type { Page, Response } from '@playwright/test';
import { NEW_CHAT_PATH, messagesView, selectMockEndpoint, sendMessage } from '../helpers';
import { waitForConversationId } from '../agents.helpers';
import { expect, test, unroute } from '../fixtures';

const PROVIDER_C = { label: 'Mock Provider C', model: 'mock-model-c' };
const MCP_SERVER_TITLE = 'E2E Memory';

const messageInput = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const duringRunSendButton = (page: Page) => page.getByTestId('during-run-send-button');
const messageTurns = (page: Page) => messagesView(page).locator('.message-render');

function isSteerRequest(response: Response) {
  return (
    response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/agents/chat/steer'
  );
}

async function selectEphemeralMCP(page: Page) {
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const serverItem = page
    .getByRole('dialog', { name: 'Attach and tools' })
    .getByRole('button', { name: new RegExp(`^${MCP_SERVER_TITLE}\\b`) });
  await expect(serverItem).toBeVisible();
  await serverItem.click();
  await expect(serverItem).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Attach and tools' })).toHaveCount(0);
  await expect(page.getByRole('listitem', { name: MCP_SERVER_TITLE, exact: true })).toBeVisible();
}

test.describe('new-chat late steer replacement handoff', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('duringRunDefaultAction', JSON.stringify('steer'));
    });
  });

  test('attaches to the promoted follow-up and returns to idle when a late steer races first-turn FINAL on a new chat @scenario:new-chat-late-steer-handoff-finishes-idle', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const label = `newchat-handoff-${Date.now()}`;
    const followupPrompt = `E2E_SLOW_REPLY:${label}-followup`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    await selectMockEndpoint(page, PROVIDER_C);
    await selectEphemeralMCP(page);

    const streamRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/agents/chat/stream/')) {
        streamRequests.push(req.url());
      }
    });

    const startResponse = await sendMessage(page, `E2E_STEER_LATE_REPLY:${label}`);
    expect(startResponse.ok()).toBeTruthy();

    /** While the first turn streams, the address may still carry the picked endpoint and model. */
    const conversationId = await waitForConversationId(page);

    const firstStreamUrl = streamRequests.find((url) => url.includes(conversationId));
    const firstEpoch = firstStreamUrl
      ? Number(new URL(firstStreamUrl).searchParams.get('generationCreatedAt'))
      : NaN;

    // Wait until the final segment streams (after the only tool boundary) so a steer cannot inject.
    await expect(messagesView(page).getByText(`E2E steer late reply done ${label}`)).toBeVisible({
      timeout: 60_000,
    });

    // Catch the exact timing window from #20428: hold the first post-steer status read until the
    // server has started the promoted follow-up generation, so authorizeTerminalTeardown takes the
    // replacement-handoff path while React Router is still on /c/new.
    let heldFirstStatus = false;
    const statusPattern = `**/api/agents/chat/status/${conversationId}**`;
    await page.route(statusPattern, async (route) => {
      if (heldFirstStatus) {
        await route.continue();
        return;
      }
      heldFirstStatus = true;
      const deadline = Date.now() + 10_000;
      let latest = await route.fetch();
      let payload = (await latest.json().catch(() => null)) as {
        active?: boolean;
        createdAt?: number;
      } | null;
      while (
        Date.now() < deadline &&
        !(
          payload?.active === true &&
          payload.createdAt != null &&
          (!Number.isFinite(firstEpoch) || payload.createdAt !== firstEpoch)
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        latest = await route.fetch();
        payload = (await latest.json().catch(() => null)) as {
          active?: boolean;
          createdAt?: number;
        } | null;
      }
      await route.fulfill({
        status: latest.status(),
        headers: latest.headers(),
        body: JSON.stringify(payload ?? {}),
      });
    });

    const input = messageInput(page);
    await input.click();
    await input.fill(followupPrompt);
    await expect(duringRunSendButton(page)).toBeVisible({ timeout: 5_000 });
    await expect(duringRunSendButton(page)).toHaveAttribute('data-during-run-action', 'steer');

    const [steerResponse] = await Promise.all([
      page.waitForResponse(isSteerRequest, { timeout: 15_000 }),
      duringRunSendButton(page).click(),
    ]);
    expect(steerResponse.status()).toBe(202);

    // The promoted follow-up must attach as a second stream in the same tab, render once, and
    // return the composer to idle when it finishes.
    await expect(messageTurns(page)).toHaveCount(4, { timeout: 90_000 });
    const followupUserTurn = messageTurns(page).nth(2);
    await expect(followupUserTurn).toContainText(followupPrompt);
    await expect(followupUserTurn.locator('.user-turn')).toBeVisible();

    const followupReplyTurn = messageTurns(page).nth(3);
    await expect(followupReplyTurn).toContainText(`E2E slow reply ${label}-followup`, {
      timeout: 60_000,
    });
    await expect(followupReplyTurn).toContainText('chunk-159', { timeout: 60_000 });

    await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
      timeout: 30_000,
    });
    expect(
      streamRequests.filter((url) => url.includes('resume=true')).length,
    ).toBeGreaterThanOrEqual(1);

    await unroute(page, statusPattern);
  });
});
