import { TaskState } from '@a2a-js/sdk';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { A2AServer, Script } from '../../../../packages/api/src/agents/a2a/server.helper';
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

/** Returned files that open in the side panel, like the ones that Run Code writes. */
const PAGES = {
  'report.html': '<!doctype html><html><body><h1>Remote report</h1></body></html>',
  'Widget.tsx': 'export default function App() { return <h1>Remote widget</h1>; }',
};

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
    await builder.getByRole('button', { name: 'Select Agent' }).click();
    await run(agent.id, token);
  } finally {
    await cleanupAgent(page, agent.id);
  }
}

const answer = (page: Page, words: string) => messagesView(page).getByText(words).last();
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
    await sendMessage(page, 'Please fail');
    await expect(answer(page, 'The remote agent could not complete the task.')).toBeVisible();
    await expect(messagesView(page).getByRole('alert')).not.toContainText('REMOTE STACK TRACE');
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
    for (const [name, heading] of [
      ['report.html', 'Remote report'],
      ['Widget.tsx', 'Remote widget'],
    ]) {
      await messagesView(page).getByRole('button', { name }).first().click();
      const preview = page.locator('#artifact-viewer iframe').contentFrame();
      await expect(preview.locator('h1')).toHaveText(heading, { timeout: 20000 });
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
