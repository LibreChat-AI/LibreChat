import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import type { Agents } from 'librechat-data-provider';
import {
  NEW_CHAT_PATH,
  fetchJson,
  getAccessToken,
  messagesView,
  selectModelSpec,
  sendMessage,
  sendMessageAndWaitForCompletion,
  stopIfRunning,
} from '../helpers';
import { getSecondaryE2EUser } from '../../../setup/users.mock';
import cleanupUser from '../../../setup/cleanupUser';

type GenerationStatus = {
  resumeState?: { runSteps?: Agents.RunStep[] };
};

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

/** A new account holds neither a token nor a cached tool list for any server. */
async function openSpecAsNewUser(
  browser: Browser,
  baseURL: string | undefined,
  label: string,
  turns: (page: Page) => Promise<void>,
) {
  const user = getSecondaryE2EUser();
  const { name, email, password } = user;
  await cleanupUser(user);
  const context = await browser.newContext({
    baseURL,
    locale: 'en-US',
    viewport: { width: 1280, height: 860 },
    storageState: { cookies: [], origins: [] },
  });
  try {
    const registered = await context.request.post('/api/auth/register', {
      data: { name, email, password, confirm_password: password },
    });
    expect(registered.ok()).toBe(true);
    const loggedIn = await context.request.post('/api/auth/login', { data: { email, password } });
    expect(loggedIn.ok()).toBe(true);
    const page = await context.newPage();
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await selectModelSpec(page, label);
    try {
      await turns(page);
    } finally {
      await stopIfRunning(page);
    }
  } finally {
    await context.close();
    await cleanupUser(user);
  }
}

async function toolCallNames(page: Page, conversationId: string): Promise<string[]> {
  const status = await fetchJson<GenerationStatus>(
    page,
    `/api/agents/chat/status/${encodeURIComponent(conversationId)}`,
    await getAccessToken(page),
  );
  return (status.resumeState?.runSteps ?? []).flatMap((step) => {
    const details = step.stepDetails as { tool_calls?: Array<{ name?: string }> };
    return (details.tool_calls ?? []).map((call) => call.name ?? '');
  });
}

async function startTurn(page: Page, text: string): Promise<string> {
  const admission = await sendMessage(page, text);
  expect(admission.ok()).toBeTruthy();
  const { conversationId } = (await admission.json()) as { conversationId?: string };
  expect(conversationId).toBeTruthy();
  return conversationId!;
}

test('a deferLoading model spec asks to sign in when the server tool is first called @scenario:mcp-oauth-spec-signs-in-at-tool-call', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const server = 'e2e-oauth-deferred';

  await openSpecAsNewUser(browser, baseURL, 'E2E OAuth On Use', async (page) => {
    const view = messagesView(page);
    const signIn = view.getByRole('button', { name: 'Sign-in to E2E OAuth Deferred' });

    await sendMessageAndWaitForCompletion(page, 'E2E_REPLY:no server needed');
    await expect(signIn).toHaveCount(0);

    const label = `${Date.now()}`;
    const conversationId = await startTurn(page, `E2E_DEFERRED_OAUTH:${label}`);
    await expect(signIn).toBeVisible({ timeout: 30_000 });
    expect(await toolCallNames(page, conversationId)).toEqual([
      'tool_search',
      `echo_mcp_${server}`,
      `oauth_mcp_${server}`,
    ]);

    const popupPromise = page.waitForEvent('popup');
    await signIn.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    const authorization = new URL(popup.url());
    authorization.searchParams.set('approve', '1');
    await popup.goto(authorization.toString());
    const returned = (turn: string) =>
      view.getByText(`E2E deferred OAuth tool returned ${turn}: E2E OAuth MCP ready`).first();
    await expect(returned(label)).toBeVisible({ timeout: 30_000 });

    /** Signed in, with the server's tools now cached: a new chat calls the tool unprompted. */
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await selectModelSpec(page, 'E2E OAuth On Use');
    const next = `${Date.now()}`;
    await startTurn(page, `E2E_DEFERRED_OAUTH:${next}`);
    await expect(returned(next)).toBeVisible({ timeout: 30_000 });
    await expect(signIn).toHaveCount(0);
  });
});

test('a deferLoading model spec still asks at turn start for a server without on_use @scenario:mcp-oauth-spec-default-signs-in-at-turn-start', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);

  await openSpecAsNewUser(browser, baseURL, 'E2E OAuth Turn Start', async (page) => {
    const conversationId = await startTurn(page, 'E2E_REPLY:no server needed');
    await expect(
      messagesView(page).getByRole('button', { name: 'Sign-in to E2E OAuth', exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    expect(await toolCallNames(page, conversationId)).toEqual(['oauth_mcp_e2e-oauth']);
  });
});
