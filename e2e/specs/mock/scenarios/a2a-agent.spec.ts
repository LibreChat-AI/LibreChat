import { TaskState } from '@a2a-js/sdk';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { A2AServer, Script } from '../../../../packages/api/src/agents/a2a/server.helper';
import type { AgentDetail } from '../agents.helpers';
import {
  NEW_CHAT_PATH,
  sendMessage,
  requestJson,
  messagesView,
  getAccessToken,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  uploadViaUnifiedButton,
} from '../helpers';
import { mark, startA2AServer, text } from '../../../../packages/api/src/agents/a2a/server.helper';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { skipUpstream, watchUpstream } from '../upstream';
import { withMongo } from '../db';

/**
 * Agents that run on a remote A2A agent, against a real A2A server. The port is the one of the
 * `a2a-example` runtime in e2e/config/librechat.e2e.yaml.
 */
const PORT = 8815;
const { COMPLETED, FAILED, AUTH, INPUT } = {
  COMPLETED: TaskState.TASK_STATE_COMPLETED,
  FAILED: TaskState.TASK_STATE_FAILED,
  AUTH: TaskState.TASK_STATE_AUTH_REQUIRED,
  INPUT: TaskState.TASK_STATE_INPUT_REQUIRED,
};

let server: A2AServer;
let signIn: () => void = () => undefined;
let finish: () => void = () => undefined;
/** The remote agent's own memory: how often each context was used. */
const turns = new Map<string, number>();

async function remoteAgent(script: Script) {
  const { contextId, userMessage, task } = script.context;
  const turn = (turns.get(contextId) ?? 0) + 1;
  turns.set(contextId, turn);
  if (task?.history.length && script.said === 'Lisbon') {
    script.artifact('Booked for Lisbon.', { id: 'booking', last: true });
    return script.status(COMPLETED);
  }
  if (script.said.includes('ask me')) return script.status(INPUT, 'Which city should it be?');
  if (script.said.includes('sign in')) {
    script.status(AUTH, 'Open the travel portal');
    await new Promise<void>((resolve) => {
      signIn = resolve;
    });
    script.artifact('Signed in and booked.', { last: true });
    return script.status(COMPLETED);
  }
  if (script.said.includes('use tools')) {
    const work = (...parts: Parameters<typeof mark>[]) =>
      script.artifact(
        parts.map((part) => mark(...part)),
        { id: 'work' },
      );
    work(['function_call', { id: 'c1', name: 'get_weather', args: { city: 'Lisbon' } }]);
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    work(['function_response', { id: 'c1', name: 'get_weather', response: STEP_RESULT }]);
    script.artifact('It is sunny.', { last: true });
    return script.status(COMPLETED);
  }
  if (script.said.includes('take time')) {
    script.artifact('Started. ');
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    script.artifact('Finished.', { append: true, last: true });
    return script.status(COMPLETED);
  }
  if (script.said.includes('wait')) {
    script.artifact('Working on it');
    return new Promise<void>(() => undefined);
  }
  if (script.said.includes('fail')) return script.status(FAILED, 'REMOTE STACK TRACE');
  const raw = userMessage.parts.find(({ content }) => content?.$case === 'raw');
  if (raw?.content?.$case === 'raw') {
    const value = Buffer.from(`copy of ${raw.content.value}`);
    const file = { mediaType: 'text/csv', filename: 'ticket.csv', metadata: undefined };
    const pages = Object.entries(PAGES).map(([filename, body]) => ({
      filename,
      mediaType: 'text/plain',
      metadata: undefined,
      content: { $case: 'raw', value: Buffer.from(body) },
    }));
    const parts = [
      text(`Read ${raw.filename}.`),
      { ...file, content: { $case: 'raw', value } },
      ...pages,
    ];
    script.artifact(parts as Parameters<Script['artifact']>[0], { last: true });
    return script.status(COMPLETED);
  }
  script.artifact(`Remote turn ${turn}: `);
  await new Promise<void>((resolve) => {
    if (script.said === 'And back') finish = resolve;
    else setTimeout(resolve, 200);
  });
  script.artifact(script.said, { append: true, last: true });
  return script.status(COMPLETED);
}

/** The result of a remote step: text, whatever it looks like. */
const STEP_RESULT = '<b>REMOTE-RESULT</b> **21** [map](javascript:alert(1))';

/** Returned files that open in the side panel, like the ones that Run code writes. */
const PAGES = {
  'report.html': '<!doctype html><html><body><h1>Remote report</h1></body></html>',
  'Widget.tsx': 'export default function App() { return <h1>Remote widget</h1>; }',
};

/**
 * The hosts a preview boot waits on, none of which the run owns: Sandpack's bundlers and package
 * CDN (`codesandbox.io`), its npm version lookup and fallback packager, and the Tailwind script
 * both templates load.
 */
const PREVIEW_HOSTS =
  /(^|\.)codesandbox\.io$|^data\.jsdelivr\.com$|\.execute-api\.[\w-]+\.amazonaws\.com$|^cdn\.tailwindcss\.com$/;

/** The preview of a returned page is served by a service worker, which the mock profile blocks. */
test.use({ serviceWorkers: 'allow' });
test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  const card = () => ({ defaultInputModes: ['text/plain', 'text/*'] });
  server = await startA2AServer(remoteAgent, card, PORT);
});

test.afterAll(() => server.close());

test.beforeEach(() => {
  server.requests.length = 0;
});

/** Lets a turn that a failed test left waiting end, so that it does not go on into the next one. */
test.afterEach(() => finish());

/**
 * How many messages reached the remote agent. Not every call: the run of a failed try may still
 * be reading its task when the next try starts.
 */
const countSent = () => server.calls().filter((call) => call === 'SendStreamingMessage').length;

async function withAgent(page: Page, run: (id: string, token: string) => Promise<void>) {
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  const agent = await requestJson<{ id: string; name: string }>(page, {
    token,
    method: 'POST',
    path: '/api/agents',
    body: {
      name: uniqueAgentName('A2A agent'),
      instructions: 'SECRET INSTRUCTIONS',
      /** This user has no key for it, and needs none. */
      provider: 'openAI',
      model: 'gpt-4o',
      sdk_runtime: { id: 'a2a-example', protocolVersion: 1 },
    },
  });
  try {
    const builder = await openAgentBuilder(page);
    await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: agent.name }).click();
    await builder.getByRole('button', { name: 'Select agent' }).click();
    await run(agent.id, token);
  } finally {
    await cleanupAgent(page, agent.id);
  }
}

/** An agent of ours, answered by the mock model, that has the remote agent as its subagent. */
async function withParent(
  page: Page,
  run: (
    childId: string,
    name: string,
    parent: { id: string; name: string },
    token: string,
  ) => Promise<void>,
) {
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  const create = (body: Record<string, unknown>) =>
    requestJson<{ id: string; name: string }>(page, {
      token,
      method: 'POST',
      path: '/api/agents',
      body: { instructions: 'SECRET INSTRUCTIONS', ...body },
    });
  const child = await create({
    name: uniqueAgentName('A2A child'),
    provider: 'openAI',
    model: 'gpt-4o',
    sdk_runtime: { id: 'a2a-example', protocolVersion: 1 },
  });
  const parent = await create({
    name: uniqueAgentName('A2A parent'),
    provider: MOCK_ENDPOINTS[0].label,
    model: MOCK_ENDPOINTS[0].model,
    subagents: { enabled: true, allowSelf: false, agent_ids: [child.id] },
  });
  try {
    await page.goto(`${NEW_CHAT_PATH}?agent_id=${parent.id}`);
    await run(child.id, child.name, parent, token);
  } finally {
    await cleanupAgent(page, parent.id);
    await cleanupAgent(page, child.id);
  }
}

const answer = (page: Page, words: string | RegExp) => messagesView(page).getByText(words).last();
const stopButton = (page: Page) => page.getByTestId('stop-generation-button');

test('streams, remembers the context, and sends only the message @scenario:a2a-agent', async ({
  page,
}, info) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'First message');
    await expect(answer(page, 'Remote turn 1: First message')).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    await page.reload();
    await sendMessage(page, 'Second message');
    await expect(answer(page, 'Remote turn 2: Second message')).toBeVisible();
    await page.screenshot({ path: info.outputPath('a2a-chat.png') });

    const sent = server.requests.filter(({ call }) => call === 'SendStreamingMessage');
    expect(sent).toHaveLength(2);
    const { parts } = JSON.parse(sent[1].body).params.message;
    expect(parts.map((part: { text: string }) => part.text)).toEqual(['Second message']);
    expect(JSON.stringify(server.requests)).not.toContain('SECRET INSTRUCTIONS');
  });
});

test('sends a message written during a run as the next turn @scenario:a2a-agent', async ({
  page,
}) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please take time');
    await expect(answer(page, 'Started.')).toBeVisible();
    await page.getByRole('textbox', { name: 'Message input' }).fill('And back');
    await expect(page.getByTestId('during-run-send-button')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('pending-steers')).toContainText('And back');
    expect(countSent()).toBe(1);
    finish();
    /** The next turn runs until the page has joined it, however long that takes. */
    await expect(answer(page, 'Remote turn 2:')).toBeVisible();
    finish();
    await expect(answer(page, 'Remote turn 2: And back')).toBeVisible();
    await expect(answer(page, 'Started. Finished.')).toBeVisible();
    expect(countSent()).toBe(2);
  });
});

test('puts the remote agent’s question to the user @scenario:a2a-agent', async ({ page }, info) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please ask me');
    const chat = messagesView(page);
    await expect(chat.getByText('Which city should it be?').first()).toBeVisible();
    await page.reload();
    const field = chat.getByRole('textbox', { name: /Which city should it be/ });
    await field.fill('Lisbon');
    await page.screenshot({ path: info.outputPath('a2a-question.png') });
    await field.press('Enter');
    await expect(answer(page, 'Booked for Lisbon.')).toBeVisible();
  });
});

test('names the host of a sign-in elsewhere and picks the task up again @scenario:a2a-agent', async ({
  page,
}, info) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please sign in');
    const chat = messagesView(page);
    await expect(chat.getByText(new RegExp(`127\\.0\\.0\\.1:${PORT}`)).first()).toBeVisible();
    await expect(chat.getByText('The agent needs you to sign in somewhere else')).toBeVisible();
    await page.screenshot({ path: info.outputPath('a2a-sign-in.png') });
    signIn();
    await chat.getByRole('button', { name: /I've done it/ }).click();
    const submit = chat.getByRole('button', { name: 'Submit', exact: true });
    if (await submit.isVisible()) await submit.click();
    await expect(answer(page, 'Signed in and booked.')).toBeVisible();
    expect(countSent()).toBe(1);
  });
});

/** The step is in a fold, as any tool call is. The card in it says where the agent runs. */
async function openStep(chat: Locator) {
  await chat.getByRole('button', { name: /get_weather/i }).click();
  const card = chat.getByRole('button', { name: /get_weather/ }).last();
  await expect(chat.getByText(`from 127.0.0.1:${PORT}`)).toBeVisible();
  if ((await card.getAttribute('aria-expanded')) === 'false') await card.click();
}

test('shows the steps of the remote agent, and keeps them from our models @scenario:a2a-agent', async ({
  page,
}, info) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please use tools');
    const chat = messagesView(page);
    await expect(chat.getByText('Running get_weather').last()).toBeVisible();
    await openStep(chat);
    finish();
    await expect(answer(page, 'It is sunny.')).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    await page.reload();
    for (const scheme of ['light', 'dark'] as const) {
      await page.evaluate((theme) => localStorage.setItem('color-theme', theme), scheme);
      await page.reload();
      await openStep(chat);
      await expect(chat.getByText(STEP_RESULT)).toBeVisible();
      await expect(chat.getByText('Lisbon').last()).toBeVisible();
      await page.screenshot({ path: info.outputPath(`a2a-step-${scheme}.png`) });
    }

    const ask = async (words: string) => {
      await sendMessage(page, `E2E_ASSERT_HISTORY:${words}`);
      return expect(answer(page, `E2E history assertion`));
    };
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await (await ask('sunny.')).toHaveText(/present: sunny\./);
    await (await ask('REMOTE-RESULT')).toHaveText(/absent: REMOTE-RESULT/);
    await (await ask('get_weather')).toHaveText(/absent: get_weather/);
  });
});

test('closes an open step on Stop @scenario:a2a-agent', async ({ page }) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please use tools');
    const chat = messagesView(page);
    await expect(chat.getByText('Running get_weather').last()).toBeVisible();
    await stopButton(page).click();
    await expect(stopButton(page)).toBeHidden();
    await expect(chat.getByText('Cancelled').first()).toBeVisible();
    await page.reload();
    await expect(chat.getByText('Cancelled').first()).toBeVisible();
    await expect(chat.getByText('Running get_weather')).toHaveCount(0);
  });
});

test('cancels the remote task on Stop, and shows our error for its failure @scenario:a2a-agent', async ({
  page,
}, info) => {
  await withAgent(page, async () => {
    await sendMessage(page, 'Please wait');
    await expect(answer(page, 'Working on it')).toBeVisible();
    await stopButton(page).click();
    await expect(stopButton(page)).toBeHidden();
    await expect.poll(() => server.calls()).toContain('CancelTask');
    /* The answer ends with what was written, also once it is read back from the server. */
    await page.reload();
    await expect(answer(page, 'Working on it')).toBeVisible();
    await expect(messagesView(page).getByRole('alert')).toHaveCount(0);
    await sendMessage(page, 'Please fail');
    await expect(answer(page, 'The remote agent could not complete the task.')).toBeVisible();
    await expect(
      messagesView(page).getByRole('alert').filter({ hasText: 'REMOTE STACK TRACE' }),
    ).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('a2a-failure.png') });
  });
});

test('sends an attached file and shows the returned one @scenario:a2a-agent', async ({
  page,
}, info) => {
  await withAgent(page, async () => {
    const file = { name: 'trip.csv', mimeType: 'text/csv', content: 'city,Lisbon' };
    expect((await uploadViaUnifiedButton(page, file)).ok()).toBe(true);
    await sendMessage(page, 'Read this');
    await expect(answer(page, 'Read trip.csv.')).toBeVisible();
    await expect(answer(page, 'Ran Save Files')).toBeVisible();
    await expect(answer(page, 'ticket.csv')).toBeVisible();
    await page.reload();
    await expect(answer(page, 'ticket.csv')).toBeVisible();
    const misses = watchUpstream(page, PREVIEW_HOSTS);
    for (const [name, heading] of [
      ['report.html', 'Remote report'],
      ['Widget.tsx', 'Remote widget'],
    ]) {
      await messagesView(page).getByRole('button', { name }).first().click();
      const preview = page.locator('#artifact-viewer iframe').contentFrame();
      try {
        /** The default wait, so that a hung host still leaves the test time to say so. */
        await expect(preview.locator('h1')).toHaveText(heading);
      } catch (error) {
        const unanswered = misses();
        if (unanswered.length === 0) throw error;
        skipUpstream("Sandpack's hosted preview", unanswered);
      }
    }
    await page.screenshot({ path: info.outputPath('a2a-files.png') });
  });
});

test('answers an API request, and refuses turns it would lose @scenario:a2a-agent', async ({
  page,
  request,
}) => {
  await withAgent(page, async (model, token) => {
    const headers = { Authorization: `Bearer ${token}` };
    const created = await request.post('/api/api-keys', { headers, data: { name: model } });
    expect(created.status(), await created.text()).toBe(201);
    const { id, key } = (await created.json()) as { id: string; key: string };
    const caller = { Authorization: `Bearer ${key}` };
    const user = { role: 'user', content: 'Over the API' };
    const earlier = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
    ];
    try {
      const chat = '/api/agents/v1/chat/completions';
      const post = (path: string, data: object) => request.post(path, { headers: caller, data });
      const one = await post(chat, { model, messages: [user] });
      expect(await one.text()).toContain('Remote turn 1: Over the API');
      const response = await post('/api/agents/v1/responses', { model, input: 'Over the API' });
      expect(await response.text()).toContain('Remote turn 1: Over the API');

      server.requests.length = 0;
      const many = await post(chat, { model, messages: [...earlier, user] });
      expect(many.status(), await many.text()).toBe(400);
      expect(await many.text()).toContain('a2a_history_unsupported');
      const input = [...earlier, user];
      const list = await post('/api/agents/v1/responses', { model, input });
      expect(list.status(), await list.text()).toBe(400);
      expect(await list.text()).toContain('a2a_history_unsupported');
      expect(server.calls()).toEqual([]);
    } finally {
      await request.delete(`/api/api-keys/${id}`, { headers });
    }
  });
});

test.describe('in the agent builder', () => {
  const runsOn = (builder: Locator) => builder.getByRole('combobox', { name: /^Runs on/ });

  const pick = async (page: Page, builder: Locator, name: string) => {
    await runsOn(builder).click();
    await page.getByRole('option', { name, exact: true }).click();
  };

  const openAgent = async (page: Page, name: string) => {
    const builder = await openAgentBuilder(page);
    await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name }).click();
    await expect(builder.getByLabel('Agent name')).toHaveValue(name);
    return builder;
  };

  const readAgent = (page: Page, token: string, id: string) =>
    requestJson<AgentDetail & { sdk_runtime?: { id: string } | null }>(page, {
      token,
      path: `/api/agents/${id}/expanded`,
    });

  test('creates, reopens and chats with a remote agent @scenario:a2a-agent', async ({
    page,
  }, info) => {
    const name = uniqueAgentName('Picked A2A agent');
    let id: string | undefined;
    try {
      const builder = await openAgentBuilder(page);
      await builder.getByLabel('Agent name').fill(name);
      await runsOn(builder).click();
      await expect(page.getByRole('option', { name: 'Night desk' })).toBeVisible();
      await expect(page.getByRole('option', { name: 'Staff desk' })).toHaveCount(0);
      await page.getByRole('option', { name: 'Travel desk' }).click();
      await expect(builder.getByText('Books trains')).toBeVisible();
      await expect(builder.getByText('(127.0.0.1:8815)')).toBeVisible();
      await expect(builder.getByLabel('Instructions', { exact: true })).toHaveCount(0);
      await expect(builder.locator('label[for="provider"]')).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('a2a-builder.png') });
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().endsWith('/api/agents'),
      );
      await builder.getByRole('button', { name: 'Create', exact: true }).click();
      const response = await saved;
      expect(response.status(), await response.text()).toBe(201);
      id = ((await response.json()) as { id: string }).id;

      const reopened = await openAgent(page, name);
      await expect(runsOn(reopened)).toContainText('Travel desk');
      await expect(reopened.getByText('Books trains')).toBeVisible();
      await reopened.getByRole('button', { name: 'Select agent' }).click();
      await sendMessage(page, 'Picked by hand');
      await expect(answer(page, 'Remote turn 1: Picked by hand')).toBeVisible();
    } finally {
      await cleanupAgent(page, id);
    }
  });

  test('turns an agent with tools into a remote one, and back @scenario:a2a-agent', async ({
    page,
  }, info) => {
    await page.goto(NEW_CHAT_PATH);
    const token = await getAccessToken(page);
    const { id, name } = await requestJson<AgentDetail>(page, {
      token,
      method: 'POST',
      path: '/api/agents',
      body: {
        name: uniqueAgentName('Switched A2A agent'),
        instructions: 'Kept instructions',
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
        tools: ['execute_code'],
        subagents: { enabled: true },
      },
    });
    const save = async (builder: Locator) => {
      const saved = page.waitForResponse((response) => response.request().method() === 'PATCH');
      await builder.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await saved).status()).toBe(200);
      return readAgent(page, token, id);
    };
    try {
      const builder = await openAgent(page, name ?? '');
      await pick(page, builder, 'Travel desk');
      await expect(builder.getByText('Saving removes these settings')).toContainText(
        'Tools, Subagents.',
      );
      await page.screenshot({ path: info.outputPath('a2a-builder-switch.png') });
      expect(await save(builder)).toMatchObject({
        tools: [],
        subagents: { enabled: false },
        sdk_runtime: { id: 'a2a-example' },
        model: MOCK_ENDPOINTS[0].model,
      });
      await builder.getByRole('button', { name: 'Select agent' }).click();
      await sendMessage(page, 'After the switch');
      await expect(answer(page, 'Remote turn 1: After the switch')).toBeVisible();

      const reopened = await openAgent(page, name ?? '');
      await pick(page, reopened, 'A model you set up here');
      const local = await save(reopened);
      expect(local.sdk_runtime ?? null).toBeNull();
      expect(local.instructions).toBe('Kept instructions');
      await reopened.getByRole('button', { name: 'Select agent' }).click();
      await sendMessage(page, 'Back on a model');
      await expect(stopButton(page)).toBeHidden();
      expect(countSent()).toBe(1);
    } finally {
      await cleanupAgent(page, id);
    }
  });

  test('says that a remote agent does not answer, there and in the chat @scenario:a2a-agent', async ({
    page,
  }, info) => {
    const name = uniqueAgentName('Offline A2A agent');
    let id: string | undefined;
    try {
      const builder = await openAgentBuilder(page);
      await builder.getByLabel('Agent name').fill(name);
      await pick(page, builder, 'Night desk');
      await expect(builder.getByRole('alert')).toContainText('Night desk could not be reached');
      await page.screenshot({ path: info.outputPath('a2a-builder-offline.png') });
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().endsWith('/api/agents'),
      );
      await builder.getByRole('button', { name: 'Create', exact: true }).click();
      id = ((await (await saved).json()) as { id: string }).id;
      const reopened = await openAgent(page, name);
      await expect(reopened.getByRole('alert')).toContainText('could not be reached');
      await reopened.getByLabel('Agent description').fill('Edited');
      const patched = page.waitForResponse((response) => response.request().method() === 'PATCH');
      await reopened.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await patched).status()).toBe(200);
      const token = await getAccessToken(page);
      expect(await readAgent(page, token, id)).toMatchObject({
        description: 'Edited',
        sdk_runtime: { id: 'a2a-offline' },
      });
      await reopened.getByRole('button', { name: 'Select agent' }).click();
      await sendMessage(page, 'Anyone there?');
      await expect(answer(page, 'The remote agent could not be reached')).toBeVisible();
    } finally {
      await cleanupAgent(page, id);
    }
  });

  /** An agent whose stored binding is one that its user could not have saved. */
  async function withBinding(
    page: Page,
    runtime: string,
    run: (agent: AgentDetail, token: string) => Promise<void>,
    stored: { model?: string } = {},
  ) {
    await page.goto(NEW_CHAT_PATH);
    const token = await getAccessToken(page);
    const agent = await requestJson<AgentDetail>(page, {
      token,
      method: 'POST',
      path: '/api/agents',
      body: {
        name: uniqueAgentName('Bound A2A agent'),
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
        tools: ['execute_code'],
        subagents: { enabled: true },
      },
    });
    const sdk_runtime = { id: runtime, protocolVersion: 1 };
    await withMongo((db) =>
      db.collection('agents').updateOne({ id: agent.id }, { $set: { sdk_runtime, ...stored } }),
    );
    try {
      await run(agent, token);
    } finally {
      await cleanupAgent(page, agent.id);
    }
  }

  test('edits an agent that never had a model when its remote agent is gone @scenario:a2a-agent', async ({
    page,
  }) => {
    const run = async ({ id, name = '' }: AgentDetail, token: string) => {
      const builder = await openAgent(page, name);
      await expect(runsOn(builder)).toContainText('a2a-gone (not available)');
      await builder.getByLabel('Agent description').fill('Edited');
      const patched = page.waitForResponse((response) => response.request().method() === 'PATCH');
      await builder.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await patched).status()).toBe(200);
      expect(await readAgent(page, token, id)).toMatchObject({
        model: 'a2a-gone',
        description: 'Edited',
        sdk_runtime: { id: 'a2a-gone' },
      });
    };
    await withBinding(page, 'a2a-gone', run, { model: 'a2a-gone' });
  });

  for (const [runtime, state, code] of [
    ['a2a-gone', 'is configured no more', 'sdk_runtime_unavailable'],
    ['a2a-staff', 'refuses the role', 'sdk_runtime_forbidden'],
  ]) {
    test(`never runs the stored model when the remote agent ${state} @scenario:a2a-agent`, async ({
      page,
      request,
    }, info) => {
      await withBinding(page, runtime, async ({ id, name = '' }, token) => {
        const builder = await openAgent(page, name);
        await expect(runsOn(builder)).toContainText(`${runtime} (not available)`);
        await page.screenshot({ path: info.outputPath(`${runtime}.png`) });
        await builder.getByLabel('Agent description').fill('Edited');
        const patched = page.waitForResponse((response) => response.request().method() === 'PATCH');
        await builder.getByRole('button', { name: 'Save', exact: true }).click();
        expect((await patched).status()).toBe(200);
        expect(await readAgent(page, token, id)).toMatchObject({
          description: 'Edited',
          tools: ['execute_code'],
          subagents: { enabled: true },
          sdk_runtime: { id: runtime },
        });
        /** Without them the binding alone decides. */
        await withMongo((db) =>
          db
            .collection('agents')
            .updateOne({ id }, { $set: { tools: [], subagents: { enabled: false } } }),
        );
        await builder.getByRole('button', { name: 'Select agent' }).click();
        await sendMessage(page, 'Who answers?');
        await expect(
          answer(
            page,
            code.endsWith('forbidden') ? 'You do not have access to' : 'is not available',
          ),
        ).toBeVisible();

        const headers = { Authorization: `Bearer ${token}` };
        const created = await request.post('/api/api-keys', { headers, data: { name: id } });
        const { id: keyId, key } = (await created.json()) as { id: string; key: string };
        try {
          const caller = { Authorization: `Bearer ${key}` };
          const messages = [{ role: 'user', content: 'Who answers?' }];
          for (const [path, body] of [
            ['chat/completions', { messages }],
            ['responses', { input: 'Who answers?' }],
          ] as const) {
            const response = await request.post(`/api/agents/v1/${path}`, {
              headers: caller,
              data: { model: id, ...body },
            });
            expect(response.status(), await response.text()).toBeGreaterThanOrEqual(400);
            expect(await response.text()).toContain(code);
          }
        } finally {
          await request.delete(`/api/api-keys/${keyId}`, { headers });
        }
      });
    });
  }

  test('keeps addresses on the server, and one role’s agents from another @scenario:a2a-agent', async ({
    page,
    request,
  }) => {
    await page.goto(NEW_CHAT_PATH);
    const token = await getAccessToken(page);
    const headers = { Authorization: `Bearer ${token}` };
    const endpoints = await (await request.get('/api/endpoints', { headers })).text();
    expect(endpoints).toContain('a2a-example');
    expect(endpoints).not.toMatch(/a2a-staff|card\.json|:8815|:8816|sdkRuntimes/);
    for (const id of ['a2a-staff', 'e2e-sdk', 'none']) {
      const card = await request.get(`/api/agents/a2a/${id}`, { headers });
      expect(card.status()).toBe(404);
      expect(await card.json()).toEqual({ code: 'sdk_runtime_unavailable' });
    }
    const refused = await request.post('/api/agents', {
      headers,
      data: {
        name: 'Refused',
        provider: 'openAI',
        model: 'gpt-4o',
        sdk_runtime: { id: 'a2a-staff', protocolVersion: 1 },
      },
    });
    expect(refused.status()).toBe(400);
  });
});

test('works for one of our agents, and gets only its task @scenario:a2a-subagent', async ({
  page,
}, info) => {
  await withParent(page, async (childId, name) => {
    await sendMessage(page, `E2E_SUBAGENT_TASK:${childId}:Find a hotel`);
    await expect(answer(page, /The parent was told: .*Remote turn 1: Find a hotel/s)).toBeVisible();
    await expect(messagesView(page).getByText(name).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath('a2a-subagent.png') });
    const sent = server.requests.filter(({ call }) => call === 'SendStreamingMessage');
    expect(sent).toHaveLength(1);
    const { parts } = JSON.parse(sent[0].body).params.message;
    expect(parts.map((part: { text: string }) => part.text)).toEqual(['Find a hotel']);
    expect(JSON.stringify(server.requests)).not.toMatch(/SECRET INSTRUCTIONS|E2E_SUBAGENT_TASK/);
  });
});

test('is marked in the list of subagents as one that runs elsewhere @scenario:a2a-subagent', async ({
  page,
}, info) => {
  await withParent(page, async (_childId, name, parent) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.evaluate((theme) => localStorage.setItem('color-theme', theme), scheme);
      await page.goto(`${NEW_CHAT_PATH}?agent_id=${parent.id}`);
      const builder = await openAgentBuilder(page);
      await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: parent.name }).click();
      const item = builder
        .getByRole('listitem')
        .filter({ has: page.getByText('Subagents', { exact: true }) });
      await item.hover();
      await item.getByRole('button', { name: 'Configure', exact: true }).click();
      const list = page.getByRole('dialog').getByRole('region', { name: 'Subagents', exact: true });
      await expect(list.getByText(name)).toBeVisible();
      await expect(
        list.getByText('Runs outside LibreChat and receives what this agent writes to it.'),
      ).toBeVisible();
      await page.screenshot({ path: info.outputPath(`a2a-subagent-builder-${scheme}.png`) });
      await page.keyboard.press('Escape');
    }
  });
});

test('asks the user while it works for one of our agents @scenario:a2a-subagent', async ({
  page,
}, info) => {
  await withParent(page, async (childId, name) => {
    await sendMessage(page, `E2E_SUBAGENT_TASK:${childId}:Please ask me`);
    const chat = messagesView(page);
    const field = chat.getByRole('textbox', { name: /Which city should it be/ });
    await expect(field).toBeVisible();
    await expect(chat.getByText(`${name} (127.0.0.1:${PORT})`).first()).toBeVisible();
    await page.reload();
    await field.fill('Lisbon');
    await page.screenshot({ path: info.outputPath('a2a-subagent-question.png') });
    await field.press('Enter');
    await expect(answer(page, /The parent was told: .*Booked for Lisbon\./s)).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    await page.reload();
    await expect(answer(page, /The parent was told: .*Booked for Lisbon\./s)).toBeVisible();
    await page.locator('[data-subagent-tool-call]').first().click();
    const panel = page.getByRole('region', { name: 'Child agent activity' });
    await expect(panel.getByText('Which city should it be?').first()).toBeVisible();
    await expect(panel.getByText('Lisbon', { exact: true }).first()).toBeVisible();
    await expect(panel.getByText('Booked for Lisbon.').first()).toBeVisible();
    await page.screenshot({ path: info.outputPath('a2a-subagent-answered.png') });
  });
});

test('is cancelled with the run of our agent @scenario:a2a-subagent', async ({ page }) => {
  await withParent(page, async (childId) => {
    await sendMessage(page, `E2E_SUBAGENT_TASK:${childId}:Please wait`);
    await expect.poll(countSent).toBe(1);
    await expect.poll(() => server.calls()).toContain('SendStreamingMessage');
    await stopButton(page).click();
    await expect(stopButton(page)).toBeHidden();
    await expect.poll(() => server.calls()).toContain('CancelTask');
  });
});

test('works for one of our agents over the API, which cannot wait for an answer @scenario:a2a-subagent', async ({
  page,
  request,
}) => {
  await withParent(page, async (childId, _name, { id: model }, token) => {
    const headers = { Authorization: `Bearer ${token}` };
    const created = await request.post('/api/api-keys', { headers, data: { name: model } });
    expect(created.status(), await created.text()).toBe(201);
    const { id, key } = (await created.json()) as { id: string; key: string };
    const caller = { Authorization: `Bearer ${key}` };
    const responses = '/api/agents/v1/responses';
    const ask = (path: string, task: string, data: object = {}) => {
      const text = `E2E_SUBAGENT_TASK:${childId}:${task}`;
      const said =
        path === responses ? { input: text } : { messages: [{ role: 'user', content: text }] };
      return request.post(path, { headers: caller, data: { model, ...said, ...data } });
    };
    try {
      const answers = await Promise.all([
        ask('/api/agents/v1/chat/completions', 'One').then((response) => response.text()),
        ask(responses, 'Two').then((response) => response.text()),
      ]);
      expect(answers[0]).toContain('Remote turn 1: One');
      expect(answers[1]).toContain('Remote turn 1: Two');
      const streamed = await (await ask(responses, 'Three', { stream: true })).text();
      expect(streamed).toContain('Remote turn 1: Three');

      const queued = await ask(responses, 'Four', { background: true, store: true });
      const { id: responseId } = (await queued.json()) as { id: string };
      const read = async () =>
        (await request.get(`${responses}/${responseId}`, { headers: caller })).text();
      await expect.poll(read, { timeout: 60_000 }).toContain('Remote turn 1: Four');

      const asked = await (await ask(responses, 'Please ask me')).text();
      expect(asked).toContain('The parent was told:');
      expect(asked).not.toContain('Booked');
      await expect.poll(() => server.calls()).toContain('CancelTask');
    } finally {
      await request.delete(`/api/api-keys/${id}`, { headers });
    }
  });
});
