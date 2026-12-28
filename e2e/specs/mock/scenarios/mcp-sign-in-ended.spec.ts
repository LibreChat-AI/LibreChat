import { ObjectId } from 'mongodb';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  fetchJson,
  getAccessToken,
  requestJson,
  selectMockEndpoint,
  selectModelSpec,
} from '../helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { createAgent, selectAgent } from '../subagents.helpers';
import { withMongo } from '../db';

const SERVER = 'e2e-oauth';
const TITLE = 'E2E OAuth';
const TEXT = `Your ${TITLE} sign-in has ended.`;

const forget = (page: Page, token: string) =>
  requestJson(page, {
    path: '/api/user/plugins',
    token,
    method: 'POST',
    body: { pluginKey: `mcp_${SERVER}`, action: 'uninstall', auth: {} },
  });

/** What stays of a sign-in once the database has removed its expired tokens. */
async function endSignIn(page: Page, token: string) {
  const { id } = await fetchJson<{ id: string }>(page, '/api/user', token);
  await withMongo((db) =>
    db.collection('tokens').insertOne({
      userId: new ObjectId(id),
      type: 'mcp_oauth_client',
      identifier: `mcp:${SERVER}:client`,
      token: 'ended',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      metadata: { credential_set_id: 'e2e-ended' },
    }),
  );
}

const line = (page: Page) => page.getByRole('status').filter({ hasText: TEXT });

/** Approves the sign-in in the tab that its link opens. */
async function approve(page: Page) {
  const dialog = page.getByRole('dialog', { name: TITLE, exact: true });
  const link = dialog.getByRole('link').first();
  await expect(link).toBeVisible({ timeout: 15_000 });
  const url = new URL((await link.getAttribute('href')) ?? '');
  url.searchParams.set('approve', '1');
  const tab = await page.context().newPage();
  await tab.goto(url.toString());
  await tab.close();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
}

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

test('a chat says that the sign-in of its agent has ended, and takes a new one @scenario:mcp-sign-in-ended-agent', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  const token = await getAccessToken(page);
  let agent: AgentDetail | undefined;
  try {
    await forget(page, token);
    const name = uniqueAgentName('E2E Ended Sign-In');
    agent = await createAgent(page, token, name, undefined, [`echo_mcp_${SERVER}`]);

    /** Never signed in: the run asks, and the chat says nothing ahead of it. */
    const read = page.waitForResponse('**/api/mcp/connection/status');
    await selectAgent(page, name);
    await read;
    await expect(line(page)).toHaveCount(0);

    await endSignIn(page, token);
    await page.reload();
    await expect(line(page)).toBeVisible({ timeout: 15_000 });
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Still possible to send');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();

    const signIn = page.getByRole('button', { name: `Sign in to ${TITLE}`, exact: true });
    await signIn.click();
    await expect(page.getByRole('dialog', { name: TITLE, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(line(page)).toBeVisible();
    await expect(signIn).toBeFocused();

    await signIn.click();
    await approve(page);
    await expect(line(page)).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Still possible to send');
  } finally {
    try {
      await forget(page, token);
    } finally {
      if (agent) await cleanupAgent(page, agent.id);
    }
  }
});

test('the line follows the servers chosen in the message box and can be closed @scenario:mcp-sign-in-ended-composer', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  const token = await getAccessToken(page);
  try {
    await forget(page, token);
    await endSignIn(page, token);
    await page.reload();
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await expect(line(page)).toHaveCount(0);

    /** A server already chosen: the palette offers a sign-in for one that has none. */
    await selectModelSpec(page, 'E2E OAuth Turn Start');
    await expect(line(page)).toBeVisible();

    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(line(page)).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeFocused();
  } finally {
    await forget(page, token);
  }
});
