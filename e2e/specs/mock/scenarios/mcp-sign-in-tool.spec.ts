import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Agents } from 'librechat-data-provider';
import type { AgentDetail } from '../agents.helpers';
import {
  NEW_CHAT_PATH,
  fetchJson,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
} from '../helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { createAgent, selectAgent } from '../subagents.helpers';

/** `oauthPrompt: on_use`; its tool is not deferred, so the model has nothing of it to call. */
const SERVER_NAME = 'e2e-oauth-deferred';
const SIGN_IN_BUTTON = /Sign-in to 127\.0\.0\.1/i;

type GenerationStatus = {
  active?: boolean;
  resumeState?: {
    pendingOAuthPrompts?: Agents.PendingMCPOAuthPrompt[];
  };
};

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

/**
 * Sends a turn whose model calls the sign-in tool it holds for a signed-out server, answers the
 * prompt after a reload, and expects the same turn to end with `expected`.
 */
async function signInDuringTurn(page: Page, answer: 'approve' | 'deny', expected: RegExp) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  const token = await getAccessToken(page);
  const clearCredential = () =>
    requestJson(page, {
      path: '/api/user/plugins',
      token,
      method: 'POST',
      body: { pluginKey: `mcp_${SERVER_NAME}`, action: 'uninstall', auth: {} },
    });
  let agent: AgentDetail | undefined;

  try {
    await clearCredential();
    const name = uniqueAgentName('E2E Sign-In Tool');
    agent = await createAgent(page, token, name, undefined, [`echo_mcp_${SERVER_NAME}`]);
    await selectAgent(page, name);

    const label = `${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const admission = await sendMessage(page, `E2E_SIGN_IN_TOOL:${label}`);
    expect(admission.ok()).toBeTruthy();
    const { conversationId } = (await admission.json()) as { conversationId?: string };
    expect(conversationId).toBeTruthy();

    const view = messagesView(page);
    const signIn = view.getByRole('button', { name: SIGN_IN_BUTTON });
    await expect(signIn).toBeVisible({ timeout: 30_000 });
    const status = await fetchJson<GenerationStatus>(
      page,
      `/api/agents/chat/status/${encodeURIComponent(conversationId!)}`,
      token,
    );
    expect(status.active).toBe(true);
    /** The prompt belongs to the model's call, so the turn did not stop for it before the model ran. */
    expect(status.resumeState?.pendingOAuthPrompts).toEqual([
      expect.objectContaining({
        toolName: `oauth_mcp_${SERVER_NAME}`,
        toolCallId: `oauth:call_e2e_sign_in_tool_${label}`,
      }),
    ]);

    await page.reload();
    await expect(signIn).toBeVisible({ timeout: 30_000 });
    await expect(signIn).toHaveCount(1);

    const popupPromise = page.waitForEvent('popup');
    await signIn.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    const authorization = new URL(popup.url());
    authorization.searchParams.set(answer, '1');
    await popup.goto(authorization.toString());

    await expect(view.getByText(expected).first()).toBeVisible({ timeout: 30_000 });
    await expect(signIn).toHaveCount(0);
  } finally {
    const stop = page.getByRole('button', { name: 'Stop generating' });
    if (await stop.isVisible({ timeout: 1000 }).catch(() => false)) {
      await stop.click();
      await expect(stop).toBeHidden({ timeout: 10_000 });
    }
    try {
      await clearCredential();
    } finally {
      if (agent) await cleanupAgent(page, agent.id);
    }
  }
}

test('the model signs the user in and uses the server in the same turn @scenario:mcp-sign-in-tool-adds-tools-to-the-turn', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInDuringTurn(page, 'approve', /E2E sign-in tool passed .+: E2E OAuth MCP ready/);
});

test('a refused sign-in is reported to the model, which goes on without the server @scenario:mcp-sign-in-tool-refused', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInDuringTurn(page, 'deny', /E2E sign-in ended .+: The user declined to sign in/);
});
