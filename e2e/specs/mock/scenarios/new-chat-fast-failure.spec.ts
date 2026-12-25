import { expect, test } from '@playwright/test';
import {
  requestJson,
  sendMessage,
  messagesView,
  NEW_CHAT_PATH,
  getAccessToken,
  MOCK_ENDPOINTS,
  conversationRow,
  selectMockEndpoint,
} from '../helpers';

const STREAM_ROUTE = /\/api\/agents\/chat\/stream\//;

test.describe('a first turn that ends before its stream opens', () => {
  test('shows the error and Regenerate without a reload @scenario:new-chat-fast-failure-shows-its-error', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const label = `fast-failure-${Date.now()}`;
    const providerError = `E2E forced stream error ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const token = await getAccessToken(page);

    /** The first request for the stream is held until the turn is over, and then answered as the
     *  server answers for a run it no longer holds a final event for: with a frame that only says
     *  to read back what was saved. */
    let held = false;
    await page.route(STREAM_ROUTE, async (route) => {
      if (held) {
        await route.continue();
        return;
      }
      held = true;
      const conversationId = new URL(route.request().url()).pathname.split('/').pop() ?? '';
      await expect
        .poll(async () => {
          const status = await requestJson<{ active: boolean }>(page, {
            token,
            path: `/api/agents/chat/status/${conversationId}`,
          });
          return status.active;
        })
        .toBe(false);
      const frame = {
        final: true,
        reconcile: true,
        reconcileReason: 'terminal_payload_missing',
        terminalStatus: 'complete',
        generationProtocolVersion: 2,
        conversation: { conversationId },
      };
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: `event: message\ndata: ${JSON.stringify(frame)}\n\n`,
      });
    });

    const response = await sendMessage(page, `E2E_FORCED_ERROR:${label}`);
    expect(response.ok()).toBeTruthy();

    const error = messagesView(page).getByText(providerError);
    await expect(error.first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
    await expect(page).toHaveURL(/\/c\/(?!new)/);
    await expect(conversationRow(page, page.url())).toHaveCount(1);

    const retried = page.waitForResponse(
      (reply) =>
        reply.request().method() === 'GET' && STREAM_ROUTE.test(new URL(reply.url()).pathname),
    );
    await messagesView(page).getByRole('button', { name: 'Regenerate' }).click();
    await retried;
    await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
    await expect(error.first()).toBeVisible({ timeout: 30_000 });
    await expect(messagesView(page).getByText(`E2E_FORCED_ERROR:${label}`)).toHaveCount(1);
  });
});
