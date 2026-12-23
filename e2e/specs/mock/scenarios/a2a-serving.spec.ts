import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import type { Server } from 'node:http';
import type { Page } from '@playwright/test';
import {
  mockReply,
  sendMessage,
  requestJson,
  messagesView,
  NEW_CHAT_PATH,
  getAccessToken,
  MOCK_ENDPOINTS,
} from '../helpers';
import { cleanupAgent, uniqueAgentName, openAgentBuilder } from '../agents.helpers';
import { getE2EBaseURL } from '../../../setup/env';

/** The port is the one of the `a2a-self` runtime in e2e/config/librechat.e2e.yaml. */
const PORT = 8817;
const GATEWAY = `http://127.0.0.1:${PORT}`;
const A2A = '/api/agents/a2a/v1';

/** Which agent the gateway offers, and the key it adds. */
const offered = { agent: '', key: '' };
let bodies: string[] = [];
let gateway: Server;

/** A gateway as an operator can put before LibreChat: it adds the key and is the public address. */
test.beforeAll(async () => {
  const target = getE2EBaseURL();
  gateway = createServer(async (req, res) => {
    const card = req.url === '/card.json';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (body) bodies.push(body);
    const left = new AbortController();
    res.once('close', () => left.abort());
    try {
      const answer = await fetch(
        card ? `${target}${A2A}/${offered.agent}/agent-card.json` : `${target}${req.url}`,
        {
          method: req.method,
          signal: left.signal,
          headers: {
            authorization: `Bearer ${offered.key}`,
            'content-type': 'application/json',
            'a2a-version': String(req.headers['a2a-version'] ?? ''),
          },
          ...(body && { body }),
        },
      );
      res.writeHead(answer.status, {
        'content-type': answer.headers.get('content-type') ?? 'application/json',
      });
      if (card) return void res.end((await answer.text()).replaceAll(target, GATEWAY));
      if (answer.body) for await (const chunk of answer.body) res.write(chunk);
      res.end();
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>((resolve) => gateway.listen(PORT, '127.0.0.1', resolve));
});

test.afterAll(async () => {
  gateway.closeAllConnections();
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
});

test.beforeEach(() => {
  bodies = [];
});

/** An agent of ours, offered over A2A, and a second one that runs on it. */
async function withServedAgent(
  page: Page,
  run: (caller: { id: string }, served: { name: string }) => Promise<void>,
) {
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  const create = (body: object) =>
    requestJson<{ id: string; name: string }>(page, {
      token,
      method: 'POST',
      path: '/api/agents',
      body,
    });
  const key = await requestJson<{ id: string; key: string }>(page, {
    token,
    method: 'POST',
    path: '/api/api-keys',
    body: { name: uniqueAgentName('A2A key') },
  });
  const served = await create({
    name: uniqueAgentName('Served agent'),
    description: 'Answers over A2A',
    instructions: 'SECRET INSTRUCTIONS',
    provider: MOCK_ENDPOINTS[0].label,
    model: MOCK_ENDPOINTS[0].model,
    tools: ['ask_user_question'],
  });
  const caller = await create({
    name: uniqueAgentName('Calling agent'),
    provider: 'openAI',
    model: 'gpt-4o',
    sdk_runtime: { id: 'a2a-self', protocolVersion: 1 },
  });
  Object.assign(offered, { agent: served.id, key: key.key });
  /** The card of the agent of an earlier test is kept for a second. */
  await page.waitForTimeout(1100);
  try {
    await page.goto(`${NEW_CHAT_PATH}?agent_id=${caller.id}`);
    await run(caller, served);
  } finally {
    await cleanupAgent(page, caller.id);
    await cleanupAgent(page, served.id);
    await requestJson(page, { token, method: 'DELETE', path: `/api/api-keys/${key.id}` });
  }
}

const stopButton = (page: Page) => page.getByTestId('stop-generation-button');

test('an agent runs on an agent that LibreChat serves, and goes on in the same context @scenario:a2a-serving', async ({
  page,
}) => {
  await withServedAgent(page, async () => {
    await sendMessage(page, 'Hello over there');
    await expect(mockReply(page).last()).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    await sendMessage(page, 'And once more');
    await expect.poll(() => bodies.filter((body) => body.includes('And once more')).length).toBe(1);
    await expect(stopButton(page)).toBeHidden();
    const [first, second] = bodies
      .map((body) => JSON.parse(body))
      .filter(({ method }) => method === 'SendStreamingMessage');
    expect(first.params.message.contextId ?? '').toBe('');
    expect(second.params.message.contextId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

test('a question of the served agent is asked and answered in the chat of the caller @scenario:a2a-serving', async ({
  page,
}, info) => {
  await withServedAgent(page, async () => {
    await sendMessage(page, 'E2E_ASK_USER_QUESTION:a2a');
    const chat = messagesView(page);
    await expect(
      chat.getByText('Which environment should Bombadil use for a2a?').first(),
    ).toBeVisible();
    const field = chat.getByRole('textbox', { name: /Which environment should Bombadil use/ });
    await field.fill('staging');
    await page.screenshot({ path: info.outputPath('question.png') });
    await field.press('Enter');
    await expect(mockReply(page).last()).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    const sent = bodies.map((body) => JSON.parse(body)).filter(({ params }) => params?.message);
    expect(sent.at(-1).params.message).toMatchObject({ parts: [{ text: 'staging' }] });
    expect(sent.at(-1).params.message.taskId).toMatch(/^resp_/);
  });
});

test('a key reads the card of an agent and nothing of how it is made @scenario:a2a-serving', async ({
  page,
}) => {
  await withServedAgent(page, async (caller) => {
    const read = (agent: string, key?: string) =>
      page.request.get(`${A2A}/${agent}/agent-card.json`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      });
    const card = await read(offered.agent, offered.key);
    expect(card.status()).toBe(200);
    expect(await card.text()).not.toMatch(/SECRET INSTRUCTIONS|ask_user_question|mock/i);
    expect((await read(offered.agent)).status()).toBe(401);
    expect((await read(caller.id, offered.key)).status()).toBe(404);
    expect((await read('agent_missing', offered.key)).status()).toBe(404);
  });
});

test('the builder shows the address of an agent where its API access is managed @scenario:a2a-serving', async ({
  page,
}, info) => {
  await withServedAgent(page, async (_caller, served) => {
    const address = new RegExp(`${A2A}/${offered.agent}/agent-card\\.json$`);
    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: served.name }).click();
    await expect(form.getByLabel('Agent name')).toHaveValue(served.name);

    await form.getByRole('button', { name: 'API Access' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Copy A2A address' })).toBeVisible();
    const url = (await dialog.getByText(address).textContent()) ?? '';
    await page.screenshot({ path: info.outputPath('access.png') });
    const card = await page.request.get(url, {
      headers: { authorization: `Bearer ${offered.key}` },
    });
    expect(card.status()).toBe(200);
    expect(await card.json()).toMatchObject({ name: served.name });
    await page.keyboard.press('Escape');

    await form.getByRole('button', { name: 'Advanced' }).click();
    await expect(page.getByText(address)).toBeVisible();
    await page.screenshot({ path: info.outputPath('advanced.png') });
    await page.getByRole('button', { name: 'Back' }).first().click();

    /** The agent that runs elsewhere has no address of its own. */
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page
      .getByRole('option', { name: /Calling agent/ })
      .first()
      .click();
    await expect(form.getByLabel('Agent name')).toHaveValue(/Calling agent/);
    await form.getByRole('button', { name: 'API Access' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy A2A address' })).toHaveCount(0);
  });
});
