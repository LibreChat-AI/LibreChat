import Redis from 'ioredis';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import type { AgentDetail } from '../mock/agents.helpers';
import {
  approvalCard,
  approvalCards,
  clearApprovalInvocations,
  createAndSelectApprovalAgent,
  expectApprovalInvocationCount,
  expectCompletedApprovalToolOutput,
  startApproval,
  submitAndCapture,
  uniqueLabel,
} from '../mock/approvals.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  messagesView,
  replyPrompt,
  replyText,
  requestJson,
  selectMockEndpoint,
  sendMessage,
} from '../mock/helpers';
import { cleanupAgent, selectAgent, uniqueAgentName } from '../mock/agents.helpers';
import { controlUrl, redisPrefix, redisUri } from '../../setup/hosted';
import { withMongo } from '../mock/db';

/** Runs with `playwright.config.hosted.ts`: a web process and a separate run process. */
type Name = 'web' | 'host';

/** An answer of 240 parts that takes about 15 seconds. */
const LONG_ANSWER = 'E2E_RESUME_ICON_REPLY:';
const MIDDLE = 'chunk-010';
const END = 'chunk-239';
const RUN_LOST =
  'The server stopped before this answer was finished. Try again to get a complete one.';
/** The server ends by force after a minute. */
const STOP_LIMIT_MS = 20_000;
/** Longer than the half minute after which a charge used to be given up. */
const AWAY_MS = 45_000;

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });
test.setTimeout(180_000);

async function control(verb: 'stop' | 'kill' | 'start', name: Name) {
  const response = await fetch(`${controlUrl}/${verb}/${name}`);
  expect(response.ok, `${verb} ${name}: ${await response.text()}`).toBe(true);
}

/** Ends a process the way a deployment does, which must not take the server's whole time limit. */
async function stop(name: Name) {
  const started = Date.now();
  await control('stop', name);
  expect(Date.now() - started, `time the ${name} process took to stop`).toBeLessThan(STOP_LIMIT_MS);
}

test.afterEach(async () => {
  await Promise.all([control('start', 'web'), control('start', 'host')]);
});

const lastMessage = (page: Page) => messagesView(page).locator('.message-render').last();
const stopButton = (page: Page) => page.getByRole('button', { name: 'Stop generating' });

async function ask(page: Page, label: string) {
  expect((await sendMessage(page, replyPrompt(label))).ok()).toBe(true);
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible({ timeout: 60_000 });
  await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
}

/** Opens a chat with one finished answer and returns its id. */
async function openChat(page: Page, label: string): Promise<string> {
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await ask(page, label);
  await expect(page).toHaveURL(/\/c\/[0-9a-fA-F-]{36}$/);
  return new URL(page.url()).pathname.replace('/c/', '');
}

async function startLongAnswer(page: Page, label: string) {
  expect((await sendMessage(page, `${LONG_ANSWER}${label}`)).ok()).toBe(true);
  await expect(messagesView(page).getByText(MIDDLE)).toBeVisible({ timeout: 60_000 });
}

/** Whether the run process has written `text` to the chat's stream, which needs no web process. */
async function hasStreamed(id: string, text: string): Promise<boolean> {
  const redis = new Redis(redisUri);
  try {
    const entries = await redis.xrange(`${redisPrefix}::stream:{${id}}:chunks`, '-', '+');
    return JSON.stringify(entries).includes(text);
  } finally {
    redis.disconnect();
  }
}

async function createAgent(page: Page, name: string, body: object): Promise<AgentDetail> {
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token: await getAccessToken(page),
    method: 'POST',
    body: {
      name: uniqueAgentName(name),
      description: 'Runs in a process of its own.',
      instructions: 'Follow the scenario the test requests.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      ...body,
    },
  });
  await selectAgent(page, agent.name ?? '');
  return agent;
}

test('the web process stops soon while a page with a finished answer is open', async ({ page }) => {
  const label = uniqueLabel();
  await openChat(page, label);
  await stop('web');
  await control('start', 'web');
  await ask(page, `${label}-after`);
});

test('an answer that ends while the web process is away is charged once', async ({ page }) => {
  const label = uniqueLabel();
  const id = await openChat(page, label);
  /** Every answer costs one row for what the model read and one for what it wrote. */
  const charged = async (answers: number) => {
    const count = (tokenType: string) =>
      withMongo((db) =>
        db.collection('transactions').countDocuments({ conversationId: id, tokenType }),
      );
    await expect
      .poll(() => Promise.all([count('prompt'), count('completion')]), { timeout: 60_000 })
      .toEqual([answers, answers]);
  };
  await charged(1);

  await startLongAnswer(page, label);
  await control('kill', 'web');
  await expect.poll(() => hasStreamed(id, END), { timeout: 60_000 }).toBe(true);
  await page.waitForTimeout(AWAY_MS);
  await control('start', 'web');
  await charged(2);

  await expect(lastMessage(page)).toContainText(END, { timeout: 60_000 });
  await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
  /** A second write of the same charge would show beside the next answer's. */
  await ask(page, `${label}-after`);
  await charged(3);
});

test('an answer keeps its text when the run process is killed in the middle', async ({ page }) => {
  const label = uniqueLabel();
  await openChat(page, label);
  await startLongAnswer(page, label);
  await control('kill', 'host');
  await control('start', 'host');

  const expectStopped = async () => {
    await expect(lastMessage(page).getByRole('alert')).toContainText(RUN_LOST, { timeout: 90_000 });
    await expect(lastMessage(page)).toContainText(MIDDLE);
    await expect(lastMessage(page)).not.toContainText(END);
    await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
  };
  await expectStopped();
  await page.reload();
  await expectStopped();
  await ask(page, `${label}-after`);
});

test('a message sent while the run process is away is answered once it is back', async ({
  page,
}) => {
  const label = uniqueLabel();
  await openChat(page, label);
  await control('kill', 'host');
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.fill(replyPrompt(`${label}-away`));
  await Promise.all([
    page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
    ),
    input.press('Enter'),
  ]);
  await expect(messagesView(page).getByText(replyPrompt(`${label}-away`))).toBeVisible();
  await expect(messagesView(page).getByRole('alert')).toHaveCount(0);
  await control('start', 'host');
  await expect(lastMessage(page)).toContainText(replyText(`${label}-away`), { timeout: 90_000 });
  await expect(messagesView(page).getByRole('alert')).toHaveCount(0);
  await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
  await ask(page, `${label}-after`);
});

test('a waiting approval outlives the run process, and its tool runs once', async ({ page }) => {
  const label = uniqueLabel();
  const call = `call_e2e_approval_${label}`;
  const value = `original-${label}`;
  const output = `E2E approval probe executed: ${value}`;
  let agentId: string | undefined;
  clearApprovalInvocations(value);
  try {
    agentId = await createAndSelectApprovalAgent(page);
    await startApproval(page, label);
    await control('kill', 'host');
    await control('start', 'host');
    const card = approvalCard(page, call);
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Approve' }).click();
    await submitAndCapture(page, card.getByRole('button', { name: 'Submit' }));
    await expectCompletedApprovalToolOutput(page, call, output);
    await expect(approvalCards(page)).toHaveCount(0);
    await page.reload();
    await expectCompletedApprovalToolOutput(page, call, output);
    await expectApprovalInvocationCount(value, 1);
  } finally {
    clearApprovalInvocations(value);
    await cleanupAgent(page, agentId);
  }
});

test('a sign-in to a tool works in the middle of a chat and again after it expired', async ({
  page,
  context,
}) => {
  await page.goto(NEW_CHAT_PATH);
  const server = 'e2e-oauth-deferred';
  const tool = `echo_mcp_${server}`;
  const agent = await createAgent(page, 'E2E Hosted OAuth', {
    tools: [tool],
    tool_options: { [tool]: { defer_loading: true } },
  });
  const signIn = page.getByRole('button', { name: 'Sign-in to E2E OAuth Deferred', exact: true });
  const send = async (label: string) =>
    expect((await sendMessage(page, `E2E_DEFERRED_OAUTH:${label}`)).ok()).toBe(true);
  const expectDone = (label: string) =>
    expect(messagesView(page).getByText(`E2E deferred OAuth tool returned ${label}`)).toContainText(
      'E2E OAuth MCP ready',
      { timeout: 90_000 },
    );
  const approve = async (browser: BrowserContext) => {
    const [popup] = await Promise.all([browser.waitForEvent('page'), signIn.click()]);
    await popup.waitForURL(/\/authorize/);
    await popup.goto(`${popup.url()}&approve=1`);
    await popup.waitForURL(/\/oauth\/success/);
    await popup.close();
  };
  const expire = (query = '') =>
    fetch(`http://127.0.0.1:${process.env.E2E_MCP_OAUTH_PORT || '8767'}/__e2e/expire${query}`, {
      method: 'POST',
    });
  try {
    const first = uniqueLabel();
    await send(first);
    await expect(signIn).toBeVisible({ timeout: 60_000 });
    await approve(context);
    await expectDone(first);
    await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });

    /** The access token alone is renewed without asking. */
    await expire();
    const second = uniqueLabel();
    await send(second);
    await expectDone(second);
    await expect(signIn).toHaveCount(0);
    await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });

    await expire('?refresh=1');
    const third = uniqueLabel();
    await send(third);
    await expect(signIn).toBeVisible({ timeout: 90_000 });
    await approve(context);
    await expectDone(third);
  } finally {
    await requestJson(page, {
      path: '/api/user/plugins',
      token: await getAccessToken(page),
      method: 'POST',
      body: { pluginKey: `mcp_${server}`, action: 'uninstall', auth: {} },
    });
    await cleanupAgent(page, agent.id);
  }
});

test('a command in a code workspace gives the chat its pull request', async ({ page }) => {
  await page.goto(NEW_CHAT_PATH);
  const { environment } = await requestJson<{ environment: { id: string } }>(page, {
    path: '/api/code-environments',
    token: await getAccessToken(page),
    method: 'POST',
    body: { name: 'E2E machine', controlPlaneId: 'e2e-vm' },
  });
  const agent = await createAgent(page, 'E2E Hosted Code', {
    tools: ['execute_code'],
    stateful_code_sessions: true,
    stateful_code_environment: 'conversation',
    code_environment_id: environment.id,
  });
  try {
    expect((await sendMessage(page, 'E2E_STATEFUL_CODE:write')).ok()).toBe(true);
    const approve = page.getByRole('button', { name: 'Approve', exact: true });
    await approve.click({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(messagesView(page)).toContainText('E2E mock reply', { timeout: 60_000 });
    await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
    await page.reload();
    await expect(page.getByTestId('header-pull-request-button')).toContainText(
      'Enterprise header pull request',
      { timeout: 60_000 },
    );
  } finally {
    await cleanupAgent(page, agent.id);
  }
});

test('an image an agent makes can be opened, downloaded and seen after both restarted', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH);
  const agent = await createAgent(page, 'E2E Hosted Image', {
    tools: ['flux'],
    model_parameters: { maxContextTokens: 128_000 },
  });
  const label = uniqueLabel();
  const image = messagesView(page).locator('img[src*="/images/"]').first();
  const expectLoaded = () =>
    expect
      .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth), {
        timeout: 60_000,
      })
      .toBeGreaterThan(0);
  try {
    const prompt = `E2E_FLUX_IMAGE:generate:polling:${label}`;
    expect((await sendMessage(page, prompt)).ok()).toBe(true);
    await expect(messagesView(page).getByText(`Flux image ready for ${label}.`)).toBeVisible({
      timeout: 60_000,
    });
    await expect(stopButton(page)).toBeHidden({ timeout: 30_000 });
    await expectLoaded();

    await image.click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page
        .getByRole('button', { name: /download/i })
        .last()
        .click(),
    ]);
    expect(await download.failure()).toBeNull();

    await Promise.all([stop('host'), stop('web')]);
    await Promise.all([control('start', 'host'), control('start', 'web')]);
    await page.reload();
    await expectLoaded();
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
