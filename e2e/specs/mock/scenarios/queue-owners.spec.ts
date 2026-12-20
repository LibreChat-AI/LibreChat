import { expect, test } from '@playwright/test';
import { cleanupAgent, createAgent, selectAgent } from '../agents.helpers';
import { requestResult } from '../content-filters.helpers';
import type { Page } from '@playwright/test';
import type { Agents, TMessage } from 'librechat-data-provider';
import {
  selectMockEndpoint,
  getAccessToken,
  messagesView,
  requestJson,
  fetchJson,
  sendMessage,
  replyPrompt,
  replyText,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
} from '../helpers';

/**
 * Interrupt preserves the response instead of draining a separate follow-up, and a follow-up
 * queued in a chat the user left drains once the run ends while the chat is off screen.
 */

const messageInput = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const duringRunSendButton = (page: Page) => page.getByTestId('during-run-send-button');
const queuedRows = (page: Page) => page.getByTestId('queued-message-row');
const messageTurns = (page: Page) => messagesView(page).locator('.message-render');
const uniqueLabel = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

/** Change chats through the router so the same in-memory queue remains mounted. */
async function visit(page: Page, path: string) {
  await page.evaluate((target) => {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
  await expect(page).toHaveURL((url) => url.pathname === path);
}

async function establishConversation(page: Page, label: string): Promise<string> {
  const setup = await sendMessage(page, replyPrompt(label));
  expect(setup.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible({ timeout: 30000 });
  await expect(page).toHaveURL(/\/c\/[0-9a-fA-F-]{36}$/, { timeout: 15000 });
  return new URL(page.url()).pathname.split('/').pop() ?? '';
}

async function typeDuringRun(page: Page, text: string) {
  const input = messageInput(page);
  await input.click();
  await input.fill(text);
  await expect(duringRunSendButton(page)).toBeVisible({ timeout: 5000 });
}

/** Waits until the server has saved the slow run's complete reply. */
async function waitForServerToFinish(page: Page, conversationId: string) {
  const token = await getAccessToken(page);
  await expect
    .poll(
      async () => {
        const messages = await fetchJson<TMessage[]>(
          page,
          `/api/messages/${encodeURIComponent(conversationId)}`,
          token,
        );
        return messages.some(
          (message) =>
            !message.isCreatedByUser &&
            message.unfinished !== true &&
            JSON.stringify(message.content ?? message.text ?? '').includes('chunk-159'),
        );
      },
      { timeout: 60000 },
    )
    .toBe(true);
}

test.describe('chat-owned queue state', () => {
  test.beforeEach(async ({ page }) => {
    /** Steer is the plain-Enter default here, so Cmd/Ctrl+Enter is the queue path. */
    await page.addInitScript(() => {
      localStorage.setItem('duringRunDefaultAction', JSON.stringify('steer'));
    });
  });

  test('Interrupt continues the current response @scenario:interrupt-and-send-drains-the-follow-up', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel('interrupt');
    const followUp = `Interrupt follow-up ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await establishConversation(page, `interrupt-setup-${label}`);

    const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
    expect(run.ok()).toBeTruthy();
    await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });

    await typeDuringRun(page, followUp);
    await messageInput(page).press('Alt+Enter');

    await expect(messagesView(page).getByText(`[steers-seen=1] ${followUp}`)).toBeVisible();
    await expect(messageTurns(page)).toHaveCount(4);
    await expect(messageTurns(page).nth(3)).toContainText(followUp);
    await expect(messagesView(page).getByText('chunk-010')).toBeVisible();
    await expect(messagesView(page).getByText('chunk-159')).toHaveCount(0);
  });

  test('a late first start claims its follow-up only in its original chat @scenario:first-turn-queue-returns-to-owner', async ({
    page,
  }) => {
    test.setTimeout(150000);
    const followUp = uniqueLabel('late-first-follow-up');
    await page.goto(NEW_CHAT_PATH);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const saved = await establishConversation(page, uniqueLabel('other-chat'));
    await visit(page, NEW_CHAT_PATH);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const prompt = `E2E_SLOW_REPLY:${followUp}`;
    const admitted = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/agents/chat/**', async (route) => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON()?.text !== prompt) {
        return route.fallback();
      }
      const response = await route.fetch();
      admitted.resolve((await response.json()).streamId);
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await messageInput(page).fill(prompt);
      await messageInput(page).press('Enter');
      const conversationId = await admitted.promise;
      await typeDuringRun(page, followUp);
      await page.getByRole('button', { name: 'Queue message for after the response' }).click();
      await expect(queuedRows(page).filter({ hasText: followUp })).toBeVisible();
      await visit(page, `/c/${saved}`);
      await expect(messagesView(page).locator('.user-turn')).toBeVisible();
      await visit(page, NEW_CHAT_PATH);
      await expect(queuedRows(page)).toHaveCount(0);
      release.resolve();
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await establishConversation(page, uniqueLabel('second-first-turn'));
      await expect(queuedRows(page)).toHaveCount(0);
      await expect(messagesView(page).getByText(followUp, { exact: true })).toHaveCount(0);
      await waitForServerToFinish(page, conversationId);
      await visit(page, `/c/${conversationId}`);
      const token = await getAccessToken(page);
      await expect
        .poll(
          async () => {
            const rows = await fetchJson<TMessage[]>(
              page,
              `/api/messages/${conversationId}`,
              token,
            );
            return rows.filter((row) => row.isCreatedByUser && row.text === followUp).length;
          },
          { timeout: 30000 },
        )
        .toBe(1);
      await expect(queuedRows(page)).toHaveCount(0);
    } finally {
      release.resolve();
    }
  });

  test('the versioned queue receipts the staged reasoning level @scenario:queued-reasoning-receipt', async ({
    page,
  }) => {
    const label = uniqueLabel('queued-reasoning');
    await page.goto(NEW_CHAT_PATH);
    const token = await getAccessToken(page);
    const agent = await createAgent(page, token, label);
    let queuedTurnId: string | undefined;
    try {
      await selectAgent(page, agent.name);
      await establishConversation(page, label);
      await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
      await typeDuringRun(page, replyPrompt(label));
      await page.getByRole('button', { name: /^Thinking: / }).click();
      await page.getByRole('radio', { name: 'Max', exact: true }).click();
      await page.keyboard.press('Escape');
      const [response] = await Promise.all([
        page.waitForResponse('**/api/agents/chat/queued-turns/v3'),
        duringRunSendButton(page).click(),
      ]);
      expect(response.status()).toBe(202);
      const { receipt } = await response.json();
      queuedTurnId = receipt.queuedTurnId;
      expect(receipt.reasoningOverride).toEqual({ key: 'effort', value: 'max' });
    } finally {
      /**
       * The turn leaves the queue before its agent does. Delivered to a removed agent it would
       * fail for good (`agent_not_found`), and that failed delivery outlives this spec as a dead
       * letter that every later spec of the tenant finds.
       */
      if (queuedTurnId != null) {
        await page.request.delete(
          `/api/agents/chat/queued-turns/${encodeURIComponent(queuedTurnId)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        );
      }
      await cleanupAgent(page, agent.id);
    }
  });

  test('a local row sends once after the admitted successor finishes off-screen @scenario:detached-admission-drains-successor', async ({
    page,
  }) => {
    test.setTimeout(150000);
    const label = uniqueLabel('admitted');
    const local = `Local follow-up ${label}`;
    await page.goto(NEW_CHAT_PATH);
    const token = await getAccessToken(page);
    const agent = await createAgent(page, token, label);
    try {
      await selectAgent(page, agent.name);
      const conversationId = await establishConversation(page, label);
      const successor = replyPrompt(`successor-${label}`);
      await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
      for (const text of [successor, local]) {
        if (text === local) {
          // An older server's unsupported response leaves this row on the client.
          await page.route('**/api/agents/chat/queued-turns', (route) =>
            route.request().method() === 'POST'
              ? route.fulfill({ status: 404, json: {} })
              : route.fallback(),
          );
        }
        await typeDuringRun(page, text);
        const [response] = await Promise.all([
          page.waitForResponse(
            (res) =>
              res.request().method() === 'POST' &&
              new URL(res.url()).pathname === '/api/agents/chat/queued-turns',
          ),
          messageInput(page).press('ControlOrMeta+Enter'),
        ]);
        expect(text === local ? response.status() === 404 : response.ok()).toBe(true);
        await expect(queuedRows(page).filter({ hasText: text })).toBeVisible();
      }
      await visit(page, NEW_CHAT_PATH);
      const history = () => fetchJson<TMessage[]>(page, `/api/messages/${conversationId}`, token);
      await expect
        .poll(
          async () => {
            const rows = await history();
            const user = rows.find((row) => row.isCreatedByUser && row.text === successor);
            return (
              user &&
              rows.find((row) => row.parentMessageId === user.messageId && !row.isCreatedByUser)
                ?.messageId
            );
          },
          { timeout: 90000 },
        )
        .toBeTruthy();
      expect((await history()).filter((row) => row.text === local)).toHaveLength(0);
      await visit(page, `/c/${conversationId}`);
      await expect
        .poll(
          async () => {
            const rows = await history();
            const user = rows.find((row) => row.isCreatedByUser && row.text === successor);
            const reply = rows.find((row) => user && row.parentMessageId === user.messageId);
            return rows.filter(
              (row) =>
                row.isCreatedByUser &&
                row.text === local &&
                row.parentMessageId === reply?.messageId,
            ).length;
          },
          { timeout: 30000 },
        )
        .toBe(1);
      await expect(queuedRows(page).filter({ hasText: local })).toHaveCount(0);
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });

  test('a follow-up queued in a chat the user left sends on return @scenario:parked-run-end-drains-on-return', async ({
    page,
  }) => {
    test.setTimeout(150000);
    const label = uniqueLabel('parked');
    const followUp = `Parked follow-up ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const conversationId = await establishConversation(page, `parked-setup-${label}`);

    const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
    expect(run.ok()).toBeTruthy();
    await typeDuringRun(page, followUp);
    await messageInput(page).press('ControlOrMeta+Enter');
    await expect(queuedRows(page).filter({ hasText: followUp })).toBeVisible({ timeout: 10000 });

    /** Leave through the router, not a reload, so the in-memory queue survives the visit. */
    await page.evaluate((path) => {
      window.history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, NEW_CHAT_PATH);
    await expect(page).toHaveURL(/\/c\/new$/);

    /** The run finishes while its chat is not on screen. */
    await waitForServerToFinish(page, conversationId);
    const token = await getAccessToken(page);
    await expect
      .poll(async () => {
        const result = await requestResult(page.request, {
          path: `/api/agents/chat/status/${encodeURIComponent(conversationId)}`,
          token,
        });
        /** The reply is stored before its run's terminal state is durable, and until it is the
         * route answers 503 `SERVER_NOT_READY` with `Retry-After`: ask again, as the client does. */
        if (result.status === 503) {
          return undefined;
        }
        expect(result.ok, result.text).toBe(true);
        const status = result.body as {
          active: boolean;
          terminalOutcome?: Agents.TerminalOutcome;
        };
        return status.active ? undefined : status.terminalOutcome;
      })
      .toMatchObject({
        status: 'complete',
        createdAt: expect.any(Number),
        userMessageId: expect.any(String),
        responseMessageId: expect.any(String),
      });
    await expect(messagesView(page).getByText(followUp)).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/c/${conversationId}(\\?.*)?$`));
    await expect(
      messagesView(page).locator('.user-turn').filter({ hasText: followUp }),
    ).toBeVisible({ timeout: 30000 });
    await expect(queuedRows(page).filter({ hasText: followUp })).toHaveCount(0);
    /** A durable queue may already have sent the follow-up, so the run it waited
     * on is found in the stored tree rather than in the latest run's status. */
    await expect
      .poll(async () => {
        const rows = await fetchJson<TMessage[]>(
          page,
          `/api/messages/${encodeURIComponent(conversationId)}`,
          token,
        );
        const prompt = rows.find(
          (row) => row.isCreatedByUser && row.text === `E2E_SLOW_REPLY:${label}`,
        );
        const reply = rows.find(
          (row) => !row.isCreatedByUser && row.parentMessageId === prompt?.messageId,
        );
        const parent = rows.find(
          (row) => row.isCreatedByUser && row.text === followUp,
        )?.parentMessageId;
        return reply != null && parent === reply.messageId;
      })
      .toBe(true);
  });

  test('a follow-up queued before the user stopped and left the run stays queued on return @scenario:stopped-run-left-keeps-follow-up-queued', async ({
    page,
  }) => {
    test.setTimeout(150000);
    const label = uniqueLabel('stopped');
    const followUp = `Stopped follow-up ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const conversationId = await establishConversation(page, `stopped-setup-${label}`);

    const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
    expect(run.ok()).toBeTruthy();
    await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });
    await typeDuringRun(page, followUp);
    await messageInput(page).press('ControlOrMeta+Enter');
    await expect(queuedRows(page).filter({ hasText: followUp })).toBeVisible({ timeout: 10000 });

    const stop = page.getByRole('button', { name: 'Stop generating' });
    await stop.click();
    await expect(stop).toBeHidden({ timeout: 15000 });

    await page.evaluate((path) => {
      window.history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, NEW_CHAT_PATH);
    await expect(page).toHaveURL(/\/c\/new$/);

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/c/${conversationId}(\\?.*)?$`));
    await expect(queuedRows(page).filter({ hasText: followUp })).toBeVisible({ timeout: 15000 });
    await expect(
      messagesView(page).locator('.user-turn').filter({ hasText: followUp }),
    ).toHaveCount(0);
  });

  test('a follow-up queued in a chat the user left for a saved chat sends on return @scenario:parked-run-end-drains-after-switching-chats', async ({
    page,
  }) => {
    const width = page.viewportSize()?.width ?? 0;
    test.skip(width < 768, 'the conversation list is in the drawer below md');
    test.setTimeout(150000);
    const label = uniqueLabel('switched');
    const followUp = `Switched follow-up ${label}`;
    const otherTitle = `Other chat ${label}`;

    /** A saved chat to switch to, titled so its list row can be found. */
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const otherId = await establishConversation(page, `switched-other-${label}`);
    await requestJson(page, {
      path: '/api/convos/update',
      token: await getAccessToken(page),
      method: 'POST',
      body: { arg: { conversationId: otherId, title: otherTitle } },
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const conversationId = await establishConversation(page, `switched-setup-${label}`);
    const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
    expect(run.ok()).toBeTruthy();
    await typeDuringRun(page, followUp);
    await messageInput(page).press('ControlOrMeta+Enter');
    await expect(queuedRows(page).filter({ hasText: followUp })).toBeVisible({ timeout: 10000 });

    /** Leave the way a user does: pick the other saved chat in the conversation list. */
    await page.getByTestId('convo-item').filter({ hasText: otherTitle }).click();
    await expect(page).toHaveURL(new RegExp(`/c/${otherId}(\\?.*)?$`));

    await waitForServerToFinish(page, conversationId);

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/c/${conversationId}(\\?.*)?$`));
    await expect(
      messagesView(page).locator('.user-turn').filter({ hasText: followUp }),
    ).toBeVisible({ timeout: 30000 });
    await expect(queuedRows(page).filter({ hasText: followUp })).toHaveCount(0);
  });
});
