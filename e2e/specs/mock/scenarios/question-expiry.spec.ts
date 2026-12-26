import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
  mockReply,
} from '../helpers';

/**
 * An `ask_user_question` nobody answers in time. The pause, the expiry sweep and the saved
 * conversation are the production ones; a config override for the signed-in user shortens the
 * approval window, and the fake model (e2e/setup/fake-model.js) asks for
 * `E2E_ASK_USER_QUESTION:`.
 */

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

const ASK_TOOL_ID = 'ask_user_question';
const MOVE_TO_COMPOSER = 'Answer from the message box';
const CARD_FIELD = 'Type your answer';
const EXPIRED = 'This request expired before it was answered.';
const TYPED = 'the staging one, please';
/** Seconds. Long enough to type into the card before it closes. */
const APPROVAL_WINDOW = 10;

async function createAgent(page: Page): Promise<AgentDetail> {
  const token = await getAccessToken(page);
  return requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Question Expiry Agent'),
      description: 'Pauses at ask_user_question until the question expires.',
      instructions: 'Ask the user the question the test requests.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: [ASK_TOOL_ID],
    },
  });
}

async function overrideApprovalWindow(page: Page, seconds: number | null): Promise<void> {
  const token = await getAccessToken(page);
  const { id } = await requestJson<{ id: string }>(page, { path: '/api/user', token });
  await requestJson(page, {
    path: `/api/admin/config/user/${id}`,
    token,
    ...(seconds == null
      ? { method: 'DELETE' }
      : {
          method: 'PUT',
          body: { overrides: { endpoints: { agents: { checkpointer: { ttl: seconds } } } } },
        }),
  });
}

test('an expired question closes, keeps the typed answer and says why after a reload @scenario:expired-question-closes-and-stays-explained', async ({
  page,
}) => {
  /* The expiry sweep runs once a minute. With Redis the store's own cleanup can end the pause
   * first, and the open tab hears of it on the sweep after. */
  test.setTimeout(240000);
  const label = `${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
  let agentId: string | undefined;

  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  try {
    const agent = await createAgent(page);
    agentId = agent.id;
    await overrideApprovalWindow(page, APPROVAL_WINDOW);

    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: agent.name }).click();
    await expect(form.getByLabel('Agent name')).toHaveValue(agent.name ?? '');
    await form.getByRole('button', { name: 'Select agent' }).click();

    const response = await sendMessage(page, `E2E_ASK_USER_QUESTION:${label}`);
    expect(response.ok()).toBeTruthy();
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    const chat = messagesView(page);
    const move = chat.getByRole('button', { name: MOVE_TO_COMPOSER });
    await expect(move).toBeVisible({ timeout: 30000 });
    const skip = chat.getByRole('button', { name: 'Skip', exact: true });
    const composer = page.getByRole('textbox', { name: 'Message input' });
    await chat.getByPlaceholder(CARD_FIELD).fill(TYPED);
    await expect(composer).toHaveValue('');

    const error = chat.getByRole('alert').filter({ hasText: EXPIRED });
    await expect(error).toBeVisible({ timeout: 150000 });
    await expect(skip).toBeHidden();
    await expect(move).toBeHidden();
    await expect(chat.getByTestId('ask-user-question-call')).toContainText('Asked');
    await expect(composer).toHaveValue(TYPED);

    await page.reload();
    await expect(error).toBeVisible({ timeout: 30000 });
    await expect(chat.getByTestId('ask-user-question-call')).toContainText('Asked');
    await expect(skip).toBeHidden();
    await expect(composer).toHaveValue(TYPED);

    await composer.fill('');
    await sendMessage(page, `carry on ${label}`);
    await expect(mockReply(page)).toBeVisible({ timeout: 30000 });
  } finally {
    await overrideApprovalWindow(page, null);
    await cleanupAgent(page, agentId);
  }
});
