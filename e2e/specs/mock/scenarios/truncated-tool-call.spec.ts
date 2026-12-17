import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { TMessage } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import {
  fetchJson,
  sendMessage,
  messagesView,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  getAccessToken,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import {
  seedMessages,
  seedConversations,
  deleteConversations,
  deleteMessagesByConversation,
} from '../db';
import { getE2EUser } from '../../../setup/user';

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

async function startChat(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
}

test.describe('Truncated tool calls', () => {
  test('a tool call cut off at the output token limit is dropped, shows a localized notice, and is not replayed @scenario:truncated-tool-call-drops-card-and-shows-localized-notice', async ({
    page,
  }) => {
    const label = `trunc-${randomUUID().slice(0, 8)}`;
    await startChat(page);

    const response = await sendMessage(page, `E2E_TRUNCATED_TOOL_CALL:${label}`);
    expect(response.ok()).toBeTruthy();

    const view = messagesView(page);
    await expect(view.getByText(NOTICE)).toBeVisible({ timeout: 30_000 });
    await expect(view.getByText(/An error occurred while processing the request/i)).toHaveCount(0);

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
    await expect(view.getByText('bash_tool')).toHaveCount(0);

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
  });

  test('a legacy persisted truncated tool call is stripped before history replay on the next turn @scenario:legacy-truncated-tool-call-not-replayed-on-next-turn', async ({
    page,
  }) => {
    const label = `legacy-${randomUUID().slice(0, 8)}`;
    const conversationId = randomUUID();
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();
    const { email } = getE2EUser();
    createdConversationIds.push(conversationId);

    await seedConversations(email, [
      { conversationId, title: `Legacy truncated tool ${label}`, updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, [
      {
        messageId: userMessageId,
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        text: 'Write a large file.',
        isCreatedByUser: true,
        sender: 'User',
      },
      {
        messageId: assistantMessageId,
        parentMessageId: userMessageId,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'call_done_1',
              name: 'bash_tool',
              type: 'tool_call',
              args: '{"command":"ls"}',
              output: 'README.md',
              progress: 1,
              runStepStatus: 'completed',
            },
          },
          {
            type: 'tool_call',
            tool_call: {
              id: 'call_trunc_legacy',
              name: 'bash_tool',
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
    ]);

    await page.goto(`/c/${conversationId}`, { timeout: 15_000 });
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
      aiToolCalls: [{ id: 'call_done_1', name: 'bash_tool', args: { command: 'ls' } }],
      toolMessages: [{ tool_call_id: 'call_done_1', content: 'README.md' }],
    });
  });
});
