import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';

/** An agent of the signed-in person, and a key that calls it as another program does. */
async function remote(request: APIRequestContext) {
  const refreshed = await request.post('/api/auth/refresh');
  const { token } = (await refreshed.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}` };
  const created = await request.post('/api/agents', {
    headers,
    data: {
      name: `Live answer ${randomUUID()}`,
      provider: 'Mock Provider A',
      model: 'mock-model-a',
      model_parameters: {},
      tools: [],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const agent = (await created.json()) as { id: string };
  const reply = await request.post('/api/api-keys', { headers, data: { name: 'Live answer' } });
  expect(reply.status()).toBe(201);
  const key = (await reply.json()) as { id: string; key: string };
  return {
    /** Starts a run in the background and names the chat it writes into. */
    async ask(input: string): Promise<string> {
      const data = { model: agent.id, input, store: true, background: true };
      const started = await request.post('/api/agents/v1/responses', {
        headers: { Authorization: `Bearer ${key.key}` },
        data,
      });
      expect(started.ok(), await started.text()).toBe(true);
      let chat: string | undefined;
      await expect
        .poll(async () => {
          const active = await request.get('/api/agents/chat/active', { headers });
          const { answering = {} } = (await active.json()) as {
            answering?: Record<string, string[]>;
          };
          [chat] = Object.keys(answering);
          return chat;
        })
        .toBeTruthy();
      return chat ?? '';
    },
    cleanup: async () => {
      await request.delete(`/api/api-keys/${key.id}`, { headers });
      await request.delete(`/api/agents/${agent.id}`, { headers });
    },
  };
}

test('an open chat shows the answer of an API run while it is written @scenario:api-run-live', async ({
  page,
}) => {
  const program = await remote(page.request);
  try {
    const label = randomUUID().slice(0, 8);
    const chat = await program.ask(`E2E_SLOW_REPLY:${label}`);
    await page.goto(`/c/${chat}`);
    const row = page.getByTestId('answering');
    await expect(row).toContainText(label);
    const early = ((await row.textContent()) ?? '').length;
    await expect.poll(async () => ((await row.textContent()) ?? '').length).toBeGreaterThan(early);

    /** The answer is not the reader's to stop, and the composer stays theirs. */
    await expect(page.getByTestId('stop-generation-button')).toHaveCount(0);
    await page.getByTestId('text-input').fill('My own draft');

    await page.reload();
    await expect(row).toContainText(label);
    await page.getByTestId('text-input').fill('My own draft');

    await expect(row).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('.agent-turn').filter({ hasText: label })).toHaveCount(1);
    await expect(page.getByTestId('text-input')).toHaveValue('My own draft');
  } finally {
    await program.cleanup();
  }
});
