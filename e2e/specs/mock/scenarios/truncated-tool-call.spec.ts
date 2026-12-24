import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { TMessage } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import {
  fetchJson,
  requestJson,
  sendMessage,
  messagesView,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  getAccessToken,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { withMongo, deleteConversations, deleteMessagesByConversation } from '../db';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';

const NOTICE =
  'The model reached its maximum output token limit before finishing a tool call. Increase Max Output Tokens or ask for a smaller output, then try again.';
const createdConversationIds: string[] = [];

test.describe.configure({ timeout: 120_000 });

test.afterAll(async () => {
  await deleteMessagesByConversation(createdConversationIds);
  await deleteConversations(createdConversationIds);
});

const conversationIdOf = (page: Page) => new URL(page.url()).pathname.split('/c/')[1] ?? '';

async function persistedReplies(page: Page, conversationId: string): Promise<TMessage[]> {
  const token = await getAccessToken(page);
  const messages = await fetchJson<TMessage[]>(
    page,
    `/api/messages/${encodeURIComponent(conversationId)}`,
    token,
  );
  return messages.filter((message) => message.isCreatedByUser === false);
}

async function startCalculatorAgentChat(page: Page): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  const token = await getAccessToken(page);
  const agent = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('Truncated Tool'),
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: ['calculator'],
    },
  });
  await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agent.id)}`, {
    timeout: 15_000,
  });
  return agent.id;
}

test.describe('Truncated tool calls', () => {
  test('a tool call cut off at the output token limit is dropped, shows a localized notice, and is not replayed @scenario:truncated-tool-call-drops-card-and-shows-localized-notice', async ({
    page,
  }) => {
    const label = `trunc-${randomUUID().slice(0, 8)}`;
    const agentId = await startCalculatorAgentChat(page);

    try {
      const response = await sendMessage(page, `E2E_TRUNCATED_TOOL_CALL:${label}`);
      expect(response.ok()).toBeTruthy();

      const view = messagesView(page);
      await expect(view.getByText(NOTICE)).toBeVisible({ timeout: 30_000 });
      await expect(view.getByText(/An error occurred while processing the request/i)).toHaveCount(
        0,
      );

      const conversationId = conversationIdOf(page);
      createdConversationIds.push(conversationId);
      await expect
        .poll(async () => {
          const replies = await persistedReplies(page, conversationId);
          return replies[0]?.content ?? [];
        })
        .toEqual([{ type: 'error', error: JSON.stringify({ type: 'tool_call_truncated' }) }]);

      await page.reload();
      await expect(view.getByText(NOTICE)).toBeVisible({ timeout: 30_000 });
      await expect(view.getByText('calculator')).toHaveCount(0);

      const followUp = await sendMessageAndWaitForCompletion(
        page,
        `E2E_REPORT_TOOL_HISTORY:${label}`,
      );
      expect(followUp.ok()).toBeTruthy();

      const report = view.getByText(new RegExp(`E2E tool history ${label}: `)).last();
      await expect(report).toBeVisible({ timeout: 30_000 });
      const text = (await report.textContent()) ?? '';
      const history = JSON.parse(text.slice(text.indexOf('{')));
      expect(history).toEqual({ aiToolCalls: [], toolMessages: [] });
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('a legacy persisted truncated tool call is stripped before history replay on the next turn @scenario:legacy-truncated-tool-call-not-replayed-on-next-turn', async ({
    page,
  }) => {
    const label = `legacy-${randomUUID().slice(0, 8)}`;
    const agentId = await startCalculatorAgentChat(page);

    try {
      const seedTurn = await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${label}`);
      expect(seedTurn.ok()).toBeTruthy();

      const conversationId = conversationIdOf(page);
      createdConversationIds.push(conversationId);
      const replies = await persistedReplies(page, conversationId);
      const assistantMessageId = replies[0]?.messageId;
      expect(assistantMessageId).toBeTruthy();

      /** Rewrite the persisted assistant reply to the legacy shape saved before this fix. */
      await withMongo(async (db) => {
        await db.collection('messages').updateOne(
          { messageId: assistantMessageId },
          {
            $set: {
              text: '',
              content: [
                {
                  type: 'tool_call',
                  tool_call: {
                    id: 'call_done_1',
                    name: 'calculator',
                    type: 'tool_call',
                    args: '{"input":"2+2"}',
                    output: '4',
                    progress: 1,
                    runStepStatus: 'completed',
                  },
                },
                {
                  type: 'tool_call',
                  tool_call: {
                    id: 'call_trunc_legacy',
                    name: 'calculator',
                    type: 'tool_call',
                    args: '',
                    runStepStatus: 'failed',
                  },
                },
                {
                  type: 'error',
                  error: JSON.stringify({ type: 'tool_call_truncated' }),
                },
              ],
            },
          },
        );
      });

      await page.reload();
      await expect(messagesView(page).getByText(NOTICE)).toBeVisible({ timeout: 30_000 });

      const followUp = await sendMessageAndWaitForCompletion(
        page,
        `E2E_REPORT_TOOL_HISTORY:${label}`,
      );
      expect(followUp.ok()).toBeTruthy();

      const report = messagesView(page)
        .getByText(new RegExp(`E2E tool history ${label}: `))
        .last();
      await expect(report).toBeVisible({ timeout: 30_000 });
      const text = (await report.textContent()) ?? '';
      const history = JSON.parse(text.slice(text.indexOf('{')));
      expect(history).toEqual({
        aiToolCalls: [{ id: 'call_done_1', name: 'calculator', args: { input: '2+2' } }],
        toolMessages: [{ tool_call_id: 'call_done_1', content: '4' }],
      });
    } finally {
      await cleanupAgent(page, agentId);
    }
  });
});
