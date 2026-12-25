import OpenAI from 'openai';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import cleanupUser from '../../../setup/cleanupUser';
import { loginAdmin } from '../content-filters.helpers';

test('registered SDK worker receives only admitted file bytes on the public endpoints @scenario:headless-sdk-files', async ({
  playwright,
  baseURL,
}, info) => {
  test.setTimeout(120000);
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Authorization: 'Bearer ' + (await loginAdmin(api)) };
  const create = await api.post('/api/agents', {
    headers,
    data: {
      name: 'SDK host files ' + randomUUID(),
      provider: 'Mock Provider A',
      model: 'mock-model-a',
      model_parameters: {},
      tools: [],
      sdk_runtime: { id: 'remote-example', protocolVersion: 1 },
    },
  });
  expect(create.status(), await create.text()).toBe(201);
  const model = (await create.json()).id;
  const key = await api.post('/api/api-keys', { headers, data: { name: 'SDK file test' } });
  expect(key.status()).toBe(201);
  const credential = await key.json();
  const client = new OpenAI({
    apiKey: credential.key,
    baseURL: baseURL + '/api/agents/v1',
    maxRetries: 0,
  });
  const outsider = {
    email: 'sdk-files-' + randomUUID() + '@example.com',
    name: 'Other file owner',
    password: randomUUID(),
  };
  const proof = randomUUID();
  const child = spawn(process.execPath, ['e2e/setup/headless-sdk-files.cjs'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      SDK_RUNTIME_AGENT_ID: model,
      SDK_RUNTIME_PROOF: proof,
      SDK_RUNTIME_PORT: process.env.E2E_REMOTE_SDK_PORT ?? '8804',
      SDK_RUNTIME_SECRET: 'e2e-remote-sdk-fixture-secret-not-a-production-key',
    },
  });
  const stopped = once(child, 'exit');
  let stdout = '';
  child.stdout.on('data', (v) => (stdout += v.toString()));
  child.stderr.on('data', (v) => (stdout += v.toString()));
  try {
    await expect.poll(() => stdout, { timeout: 15000 }).toContain('worker ready');
    const uploadFile = async (headers: { Authorization: string }, contents: string) => {
      const upload = await api.post('/api/files', {
        headers,
        multipart: {
          endpoint: 'Mock Provider A',
          endpointType: 'custom',
          message_file: 'true',
          file_id: randomUUID(),
          file: {
            name: 'sdk-proof.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from(contents),
          },
        },
      });
      expect(upload.ok(), await upload.text()).toBe(true);
      const id = (await upload.json()).file_id;
      expect(typeof id).toBe('string');
      return id as string;
    };
    const id = await uploadFile(headers, 'authorized fixture bytes');
    const registration = await api.post('/api/auth/register', {
      data: { ...outsider, confirm_password: outsider.password },
    });
    expect(registration.ok()).toBe(true);
    const login = await api.post('/api/auth/login', {
      data: { email: outsider.email, password: outsider.password },
    });
    expect(login.status()).toBe(200);
    const foreignId = await uploadFile(
      { Authorization: 'Bearer ' + (await login.json()).token },
      'other owner bytes',
    );
    const chatInput = (fileId?: string): OpenAI.ChatCompletionMessageParam[] => [
      {
        role: 'user',
        content: fileId
          ? [
              { type: 'text', text: 'inspect' },
              { type: 'file', file: { file_id: fileId } },
            ]
          : 'inspect',
      },
    ];
    const responseInput = (fileId?: string): OpenAI.Responses.ResponseInput | string =>
      fileId
        ? [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'inspect' },
                { type: 'input_file', file_id: fileId },
              ],
            },
          ]
        : 'inspect';
    expect(
      (await client.chat.completions.create({ model, messages: chatInput() })).choices[0]?.message
        .content,
    ).toBe(proof + ':empty');
    expect((await client.responses.create({ model, input: responseInput() })).output_text).toBe(
      proof + ':empty',
    );
    for (const denied of [foreignId, randomUUID()]) {
      await expect(
        client.chat.completions.create({ model, messages: chatInput(denied) }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        client.responses.create({ model, input: responseInput(denied) }),
      ).rejects.toMatchObject({ status: 404 });
    }
    const input = responseInput(id);
    const messages = chatInput(id);
    const expected = proof + ':authorized fixture bytes';
    const chat = await client.chat.completions.create({ model, messages });
    expect(chat.choices[0]?.message.content).toBe(expected);
    let chatText = '';
    for await (const chunk of await client.chat.completions.create({
      model,
      messages,
      stream: true,
    })) {
      chatText += chunk.choices[0]?.delta.content ?? '';
    }
    expect(chatText).toBe(expected);
    expect((await client.responses.create({ model, input })).output_text).toBe(expected);
    let responseText = '';
    let completed = false;
    for await (const event of await client.responses.create({ model, input, stream: true })) {
      if (event.type === 'response.output_text.delta') responseText += event.delta;
      if (event.type === 'response.completed') completed = true;
    }
    expect(responseText).toBe(expected);
    expect(completed).toBe(true);
    const admissions = stdout
      .split('\n')
      .filter((line) => line.startsWith('accepted '))
      .map((line) => JSON.parse(line.slice('accepted '.length)));
    expect(admissions.map((run) => run.files)).toEqual([0, 0, 1, 1, 1, 1]);
    expect(new Set(admissions.map((run) => run.runId)).size).toBe(6);
    await info.attach('registered-sdk-file-runs', {
      body: JSON.stringify({ clientPid: process.pid, workerPid: child.pid, admissions }),
      contentType: 'application/json',
    });
  } finally {
    if (child.exitCode == null) {
      child.kill('SIGTERM');
      await stopped;
    }
    await api.delete('/api/api-keys/' + credential.id, { headers });
    await api.delete('/api/agents/' + model, { headers });
    await cleanupUser(outsider);
    await api.dispose();
  }
});
