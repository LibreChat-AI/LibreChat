import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import { loginAdmin } from '../content-filters.helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';

const tools = [
  {
    type: 'function',
    name: 'client_lookup',
    parameters: { type: 'object', properties: { key: { type: 'string' } } },
  },
];
type Item = { type: string; call_id?: string; content?: { text?: string }[] };
type Response = { id: string; store: boolean; output: Item[]; tools: unknown[] };

async function completed(response: APIResponse, stream: boolean): Promise<Response> {
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  if (!stream) return JSON.parse(text) as Response;
  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .flatMap((line) => {
      try {
        return [JSON.parse(line.slice(6)) as { type: string; response: Response }];
      } catch {
        return [];
      }
    });
  const terminal = events.find((event) => event.type === 'response.completed');
  expect(terminal, text).toBeTruthy();
  return terminal!.response;
}

async function remote(
  request: APIRequestContext,
  token: string,
  reasoning = false,
  responsesApi = false,
  childId?: string,
) {
  const endpoint = responsesApi
    ? ['Mock Responses Transport', 'mock-native']
    : ['Mock Provider A', 'mock-model-a'];
  if (reasoning) endpoint.splice(0, 2, 'Mock Provider B', 'mock-model-b');
  const headers = { Authorization: `Bearer ${token}` };
  const created = await request.post('/api/agents', {
    headers,
    data: {
      name: `Client tools ${randomUUID()}`,
      provider: endpoint[0],
      model: endpoint[1],
      model_parameters: {},
      ...(childId && { subagents: { enabled: true, allowSelf: false, agent_ids: [childId] } }),
      tools: [],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const agent = (await created.json()) as { id: string };
  const keyResponse = await request.post('/api/api-keys', {
    headers,
    data: { name: 'Client tool continuation' },
  });
  expect(keyResponse.status()).toBe(201);
  const key = (await keyResponse.json()) as { id: string; key: string };
  return {
    agentId: agent.id,
    headers: { Authorization: `Bearer ${key.key}` },
    cleanup: async () => {
      await request.delete(`/api/api-keys/${key.id}`, { headers });
      await request.delete(`/api/agents/${agent.id}`, { headers });
    },
  };
}

/** Spelled out so a contract scenario can find its test in the source. */
const scenarios: Record<string, string> = {
  'false-false': '@scenario:responses-stored-client-tools-false-false',
  'false-true': '@scenario:responses-stored-client-tools-false-true',
  'true-false': '@scenario:responses-stored-client-tools-true-false',
  'true-true': '@scenario:responses-stored-client-tools-true-true',
};

test('a stored caller-tool reply restores its reasoning, arguments and exact result @scenario:responses-client-reasoning', async ({
  playwright,
  baseURL,
}) => {
  const request = await playwright.request.newContext({ baseURL });
  const client = await remote(request, await loginAdmin(request), true);
  try {
    for (const stream of [false, true]) {
      const post = (data: Record<string, unknown>) =>
        request.post('/api/agents/v1/responses', {
          headers: client.headers,
          data: { model: client.agentId, stream, store: true, ...data },
        });
      const first = await completed(
        await post({ tools, input: 'E2E_STORED_CLIENT_TOOLS:reasoning' }),
        stream,
      );
      const call = first.output.find((item) => item.type === 'function_call');
      expect(call?.call_id).toBe('call_a');
      const next = await completed(
        await post({
          previous_response_id: first.id,
          input: [
            { type: 'function_call_output', call_id: call!.call_id, output: 'result from caller' },
          ],
        }),
        stream,
      );
      const text = next.output.find((item) => item.type === 'message')?.content?.[0]?.text;
      expect(JSON.parse(text!)).toMatchObject({
        reasoning: 'check the client reply',
        calls: [{ id: 'call_a', name: 'client_lookup', args: { key: 'call_a' } }],
        results: [{ id: 'call_a', content: 'result from caller' }],
      });
    }
  } finally {
    await client.cleanup();
    await request.dispose();
  }
});

for (const stream of [false, true])
  for (const parallel of [false, true]) {
    test(`stored client-tool lifecycle: stream=${stream}, parallel=${parallel} ${scenarios[`${stream}-${parallel}`]}`, async ({
      playwright,
      baseURL,
      page,
    }) => {
      const request = await playwright.request.newContext({ baseURL });
      const client = await remote(request, await loginAdmin(request));
      const post = (data: object) =>
        request.post('/api/agents/v1/responses', {
          headers: client.headers,
          data: { model: client.agentId, tools, store: true, ...data },
        });
      try {
        const first = await completed(
          await post({
            stream,
            input: `E2E_STORED_CLIENT_TOOLS:${parallel ? 'parallel' : 'single'}`,
          }),
          stream,
        );
        expect(first.store).toBe(true);
        if (!stream) {
          const conversationId = await withMongo(
            async (db) =>
              (await db.collection('messages').findOne({ messageId: first.id }))?.conversationId,
          );
          await page.goto(`/c/${conversationId}`);
          await expect(
            page.getByText('Requested client_lookup from client', { exact: true }).last(),
          ).toBeVisible();
          await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
        }
        expect(first.output.map((item) => item.type)).toEqual(
          parallel ? ['function_call', 'function_call'] : ['function_call'],
        );
        const retrieved = await request.get(`/api/agents/v1/responses/${first.id}`, {
          headers: client.headers,
        });
        expect(retrieved.status()).toBe(200);
        expect(((await retrieved.json()) as Response).output).toEqual(first.output);
        const results = first.output.map((item) => ({
          type: 'function_call_output',
          call_id: item.call_id,
          output: `result:${item.call_id}`,
        }));
        if (parallel && stream) {
          const partial = await post({
            stream,
            previous_response_id: first.id,
            input: results.slice(0, 1),
          });
          expect(partial.status()).toBe(400);
        }

        const next = await completed(
          await post({
            stream,
            tools: undefined,
            previous_response_id: first.id,
            input: results.toReversed(),
          }),
          stream,
        );
        const expected = `E2E_CLIENT_RESULTS:${JSON.stringify(first.output.map((item) => ({ id: item.call_id, content: `result:${item.call_id}` })))}`;
        expect(
          next.output.flatMap((item) => item.content?.map((part) => part.text) ?? []).join(''),
        ).toBe(expected);
        expect(next.store).toBe(true);
        expect(next.tools).toEqual([]);
        if (!stream) {
          await page.reload();
          await expect(page.getByText(expected, { exact: true })).toBeVisible();
          await expect(
            page.getByText('Requested client_lookup from client', { exact: true }).last(),
          ).toBeVisible();
          await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
        }
        const later = await completed(
          await post({
            stream,
            tools: undefined,
            previous_response_id: next.id,
            input: 'E2E_STORED_CLIENT_TOOLS:verify',
          }),
          stream,
        );
        expect(
          later.output.flatMap((item) => item.content?.map((part) => part.text) ?? []).join(''),
        ).toBe(expected);
        expect(later.tools).toEqual([]);
        const unchanged = await request.get(`/api/agents/v1/responses/${first.id}`, {
          headers: client.headers,
        });
        expect(((await unchanged.json()) as Response).output).toEqual(first.output);

        const replay = await completed(
          await post({ stream, store: false, input: [...first.output, ...results] }),
          stream,
        );
        expect(replay.store).toBe(false);
        await request
          .get(`/api/agents/v1/responses/${replay.id}`, { headers: client.headers })
          .then((response) => expect(response.status()).toBe(404));
      } finally {
        await client.cleanup();
        await request.dispose();
      }
    });
  }

test('another authenticated API-key owner cannot retrieve or continue the handoff @scenario:responses-stored-client-tools-owner-isolation', async ({
  playwright,
  baseURL,
}) => {
  const request = await playwright.request.newContext({ baseURL });
  const strangerRequest = await playwright.request.newContext({ baseURL });
  const user = {
    email: `client-tools-${randomUUID()}@example.com`,
    name: 'Other tool caller',
    password: 'E2eOtherCaller123!',
  };
  const client = await remote(request, await loginAdmin(request));
  let stranger: Awaited<ReturnType<typeof remote>> | undefined;
  try {
    const registered = await strangerRequest.post('/api/auth/register', {
      data: { ...user, confirm_password: user.password },
    });
    expect(registered.ok()).toBe(true);
    // Seed an independent admitted caller before its first authenticated request.
    // This fixture changes no shared role or authorization policy.
    await withMongo(async (db) => {
      const promoted = await db
        .collection('users')
        .updateOne({ email: user.email }, { $set: { role: 'ADMIN' } });
      expect(promoted.modifiedCount).toBe(1);
    });
    const login = await strangerRequest.post('/api/auth/login', {
      data: { email: user.email, password: user.password },
    });
    expect(login.status()).toBe(200);
    const { token } = (await login.json()) as { token: string };
    stranger = await remote(strangerRequest, token);
    // Prove this credential can run its own agent before testing the foreign reference.
    await completed(
      await strangerRequest.post('/api/agents/v1/responses', {
        headers: stranger.headers,
        data: { model: stranger.agentId, input: 'hello', store: false },
      }),
      false,
    );
    const first = await completed(
      await request.post('/api/agents/v1/responses', {
        headers: client.headers,
        data: {
          model: client.agentId,
          tools,
          store: true,
          input: 'E2E_STORED_CLIENT_TOOLS:single',
        },
      }),
      false,
    );
    const read = await strangerRequest.get(`/api/agents/v1/responses/${first.id}`, {
      headers: stranger.headers,
    });
    expect(read.status()).toBe(404);
    const continued = await strangerRequest.post('/api/agents/v1/responses', {
      headers: stranger.headers,
      data: {
        model: stranger.agentId,
        previous_response_id: first.id,
        input: [
          { type: 'function_call_output', call_id: first.output[0].call_id, output: 'foreign' },
        ],
      },
    });
    expect(continued.status()).toBe(404);
    expect(await continued.text()).not.toContain('call_a');
  } finally {
    await stranger?.cleanup();
    await client.cleanup();
    await cleanupUser(user);
    await strangerRequest.dispose();
    await request.dispose();
  }
});

test('stored and stateless continuations reach the real OpenAI Responses transport @scenario:remote-native-reasoning', async ({
  playwright,
  baseURL,
}) => {
  const request = await playwright.request.newContext({ baseURL });
  const admin = await loginAdmin(request);
  const child = await remote(request, admin);
  const client = await remote(request, admin, false, true, child.agentId);
  try {
    for (const stream of [false, true]) {
      for (const store of [false, true]) {
        const nonce = randomUUID();
        const marker = `E2E_NATIVE_REASONING:${nonce}`;
        const kind = store ? 'stored' : 'stateless';
        const post = (data: Record<string, unknown>) =>
          request.post('/api/agents/v1/responses', {
            headers: client.headers,
            data: { model: client.agentId, store, stream, ...data },
          });
        const firstReply = await post({
          input: `${marker}:first:${kind}`,
          ...(!store && { include: ['reasoning.encrypted_content'] }),
        });
        const first = await completed(firstReply, stream);
        const citation = {
          type: 'url_citation',
          title: 'Continuity source',
          url: 'https://example.org/continuity',
          start_index: 0,
          end_index: 5,
        };
        expect(first.output.find((item) => item.type === 'message')?.content).toMatchObject([
          { text: `First answer ${nonce}`, annotations: [citation] },
        ]);
        if (stream) {
          const events = (await firstReply.text())
            .split('\n')
            .filter((line) => line.startsWith('data: {'))
            .map((line) => JSON.parse(line.slice(6)));
          expect(
            events.filter((event) => event.type === 'response.output_text.annotation.added'),
          ).toMatchObject([{ content_index: 0, annotation_index: 0, annotation: citation }]);
        }
        expect(JSON.stringify(first)).toContain(`First answer ${nonce}`);
        expect(JSON.stringify(first)).not.toMatch(/fixture-private-|resp_provider_/);
        const opaque = first.output.filter((i) => 'encrypted_content' in i);
        if (store) {
          expect(opaque).toHaveLength(0);
          const read = await request.get(`/api/agents/v1/responses/${first.id}`, {
            headers: client.headers,
          });
          expect(read.status()).toBe(200);
          expect((await read.json()).output).toEqual(first.output);
        } else {
          expect(opaque).toHaveLength(1);
          expect(opaque[0]).toMatchObject({
            type: 'reasoning',
            summary: [],
            encrypted_content: expect.stringMatching(/^lc_reason_1\./),
          });
        }
        const result = await completed(
          await post(
            store
              ? { previous_response_id: first.id, input: `${marker}:next:${kind}` }
              : { input: [...first.output, { role: 'user', content: `${marker}:next:${kind}` }] },
          ),
          stream,
        );
        expect(JSON.stringify(result)).toContain('Verified provider wire');
        if (store) {
          await withMongo(async (db) => {
            const edit = await db
              .collection('messages')
              .updateOne(
                { messageId: first.id, 'content.type': 'text' },
                { $set: { 'content.$.text': 'Edited after citation' } },
              );
            expect(edit.modifiedCount).toBe(1);
          });
          const read = await request.get(`/api/agents/v1/responses/${first.id}`, {
            headers: client.headers,
          });
          expect(read.status()).toBe(200);
          const edited = (await read.json()) as Response;
          expect(edited.output.find((item) => item.type === 'message')?.content).toMatchObject([
            { text: 'Edited after citation', annotations: [] },
          ]);
        } else {
          const forged = first.output.map((item) =>
            item.type === 'reasoning'
              ? { ...item, encrypted_content: 'lc_reason_1.invalid' }
              : item,
          );
          const addedImage = first.output.map((item) =>
            item.type === 'message'
              ? {
                  ...item,
                  content: [
                    ...item.content,
                    { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
                  ],
                }
              : item,
          );
          for (const altered of [forged, addedImage]) {
            const denial = await post({
              stream: false,
              input: [...altered, { role: 'user', content: `${marker}:next:stateless` }],
            });
            expect(denial.status()).toBe(400);
            expect(await denial.json()).toMatchObject({
              error: { code: 'invalid_reasoning_continuation' },
            });
          }
        }
      }
    }
  } finally {
    await client.cleanup();
    await child.cleanup();
    await request.dispose();
  }
});
