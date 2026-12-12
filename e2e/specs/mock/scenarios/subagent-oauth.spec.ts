import { expect, test } from '@playwright/test';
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

const SERVER_NAME = 'e2e-oauth';
const LABEL = 'oauth-reconnect';
const SIGN_IN_BUTTON = /Sign-in to 127\.0\.0\.1/i;

type GenerationStatus = {
  active?: boolean;
  resumeState?: {
    pendingOAuthPrompts?: Agents.PendingMCPOAuthPrompt[];
  };
};

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

test('a subagent sign-in prompt joins the running parent reply @scenario:subagent-oauth-prompt-joins-parent-reply', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const created: AgentDetail[] = [];
  let token = '';
  const clearCredential = () =>
    requestJson(page, {
      path: '/api/user/plugins',
      token,
      method: 'POST',
      body: { pluginKey: `mcp_${SERVER_NAME}`, action: 'uninstall', auth: {} },
    });

  try {
    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    token = await getAccessToken(page);
    await clearCredential();
    const child = await createAgent(page, token, uniqueAgentName('E2E OAuth Child'), undefined, [
      `echo_mcp_${SERVER_NAME}`,
    ]);
    created.push(child);
    const parentName = uniqueAgentName('E2E OAuth Parent');
    created.push(
      await createAgent(page, token, parentName, {
        enabled: true,
        allowSelf: false,
        agent_ids: [child.id],
      }),
    );

    await selectAgent(page, parentName);
    const admission = await sendMessage(page, `E2E_SUBAGENT_RESULT:${child.id}:${LABEL}`);
    expect(admission.ok()).toBeTruthy();
    const { conversationId } = (await admission.json()) as { conversationId?: string };
    expect(conversationId).toBeTruthy();

    const view = messagesView(page);
    const signIn = view.getByRole('button', { name: SIGN_IN_BUTTON });
    const reply = view
      .locator('.message-render')
      .filter({ has: page.locator(`[data-subagent-tool-call="call_e2e_subagent_${LABEL}"]`) });
    const siblings = view.locator('nav [role="status"]');
    /** One reply holds both the specialist card and its sign-in prompt, and no second copy of
     *  the turn exists to page to: a duplicate shows up as a sibling counter. */
    const expectOneReplyWithPrompt = async () => {
      await expect(signIn).toBeVisible({ timeout: 30_000 });
      await expect(signIn).toHaveCount(1);
      await expect(reply).toHaveCount(1);
      await expect(reply.getByRole('button', { name: SIGN_IN_BUTTON })).toBeVisible();
      await expect(siblings).toHaveCount(0);
    };

    await expectOneReplyWithPrompt();
    const status = await fetchJson<GenerationStatus>(
      page,
      `/api/agents/chat/status/${encodeURIComponent(conversationId!)}`,
      token,
    );
    expect(status.active).toBe(true);
    expect(status.resumeState?.pendingOAuthPrompts).toEqual([
      expect.objectContaining({ toolName: `oauth_mcp_${SERVER_NAME}` }),
    ]);

    await page.reload();
    await expectOneReplyWithPrompt();

    /** Consent resumes the same parent execution instead of starting another reply. */
    const popupPromise = page.waitForEvent('popup');
    await signIn.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    const authorization = new URL(popup.url());
    authorization.searchParams.set('approve', '1');
    await popup.goto(authorization.toString());
    await expect(
      page.getByText(`E2E subagent streamed result ${LABEL}`, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(signIn).toHaveCount(0);
    await expect(siblings).toHaveCount(0);
  } finally {
    const stop = page.getByRole('button', { name: 'Stop generating' });
    if (await stop.isVisible({ timeout: 1000 }).catch(() => false)) {
      await stop.click();
      await expect(stop).toBeHidden({ timeout: 10_000 });
    }
    try {
      await clearCredential();
    } finally {
      for (const agent of created.reverse()) {
        await cleanupAgent(page, agent.id);
      }
    }
  }
});
