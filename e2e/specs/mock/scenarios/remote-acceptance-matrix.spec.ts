import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import { loginAdmin } from '../content-filters.helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';

test('records the four remote agent execution surfaces through public paths @scenario:remote-acceptance-matrix', async ({
  playwright,
  baseURL,
}, info) => {
  test.setTimeout(240000);
  const { runRemoteAcceptance } = await import('../../../acceptance/remote-agents.mjs');
  const owner = await playwright.request.newContext({ baseURL });
  const foreign = await playwright.request.newContext({ baseURL });
  const profile = {
    name: 'Matrix foreign owner',
    email: 'matrix-' + randomUUID() + '@example.com',
    password: 'TestOtherMatrix123!',
  };
  const cleanup: Array<() => Promise<unknown>> = [];
  async function provision(api: APIRequestContext, token: string, worker = false) {
    const headers = { Authorization: 'Bearer ' + token };
    const response = await api.post('/api/agents', {
      headers,
      data: {
        name: 'Matrix ' + randomUUID(),
        provider: 'Mock Provider A',
        model: 'mock-model-a',
        model_parameters: {},
        tools: ['calculator'],
        ...(worker && { sdk_runtime: { id: 'remote-example', protocolVersion: 1 } }),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
    const agent = (await response.json()).id;
    cleanup.push(() => api.delete('/api/agents/' + agent, { headers }));
    const result = await api.post('/api/api-keys', {
      headers,
      data: { name: 'Four surface acceptance' },
    });
    expect(result.status(), await result.text()).toBe(201);
    const credential = await result.json();
    cleanup.push(() => api.delete('/api/api-keys/' + credential.id, { headers }));
    return { agent, key: credential.key };
  }
  try {
    const token = await loginAdmin(owner);
    const user = await provision(owner, token);
    const worker = await provision(owner, token, true);
    expect(
      (
        await foreign.post('/api/auth/register', {
          data: { ...profile, confirm_password: profile.password },
        })
      ).ok(),
    ).toBeTruthy();
    await withMongo(async (db) => {
      await db.collection('users').updateOne({ email: profile.email }, { $set: { role: 'ADMIN' } });
    });
    const login = await foreign.post('/api/auth/login', {
      data: { email: profile.email, password: profile.password },
    });
    expect(login.status()).toBe(200);
    const outsider = await provision(foreign, (await login.json()).token);
    const upload = await owner.post('/api/files', {
      headers: { Authorization: 'Bearer ' + token },
      multipart: {
        endpoint: 'Mock Provider A',
        endpointType: 'custom',
        message_file: 'true',
        file_id: randomUUID(),
        file: {
          name: 'matrix.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('matrix attachment proof'),
        },
      },
    });
    expect(upload.ok(), await upload.text()).toBeTruthy();
    const proof = randomUUID();
    const proc = spawn(process.execPath, ['e2e/setup/headless-sdk-files.cjs'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SDK_RUNTIME_AGENT_ID: worker.agent,
        SDK_RUNTIME_PORT: process.env.E2E_REMOTE_SDK_PORT ?? '8804',
        SDK_RUNTIME_SECRET: 'e2e-remote-sdk-fixture-secret-not-a-production-key',
        SDK_RUNTIME_PROOF: proof,
      },
    });
    const stopped = once(proc, 'exit');
    let output = '';
    proc.stdout.on('data', (v) => (output += v.toString()));
    proc.stderr.on('data', (v) => (output += v.toString()));
    try {
      await expect.poll(() => output, { timeout: 20000 }).toContain('worker ready');
      const report = await runRemoteAcceptance({
        baseURL: baseURL + '/api/agents',
        key: user.key,
        agent: user.agent,
        workerAgent: worker.agent,
        workerProof: proof,
        foreignKey: outsider.key,
        foreignAgent: outsider.agent,
        file: (await upload.json()).file_id,
        filePrompt: 'E2E_ASSERT_PROVIDER_FILE:matrix.txt',
        fileProof: 'E2E provider file assertion passed: matrix.txt',
        workerFileProof: proof + ':matrix attachment proof',
        toolPrompt: 'E2E_STORED_CLIENT_TOOLS:verify',
        workerToolPrompt: 'E2E_MATRIX_WORKER_TOOL',
        workerToolProof: '4819',
        foreignTenant: process.env.TRUST_TENANT_HEADER === 'true' ? 'unrelated-org' : undefined,
        readUsage: async (_surface: string, id: string) => {
          return withMongo(async (db) => {
            const owner = await db
              .collection('users')
              .findOne({ email: getPrimaryE2EUser().email });
            const query = { messageId: id, user: owner?._id };
            await expect
              .poll(() => db.collection('transactions').countDocuments(query))
              .toBeGreaterThan(0);
            const rows = await db.collection('transactions').find(query).toArray();
            const amount = (tokenType: string) =>
              rows
                .filter((row) => row.tokenType === tokenType)
                .reduce((total, row) => total + Math.abs(row.rawAmount ?? 0), 0);
            return { input: amount('prompt'), output: amount('completion') };
          });
        },
        waitForBackgroundStart: async (surface: string, marker: string) => {
          if (surface === 'registered-worker')
            await expect
              .poll(() => output.includes('started ' + marker), { timeout: 25000 })
              .toBe(true);
          else {
            const file = 'e2e/.generated/matrix-cancel-' + marker + '.started';
            cleanup.push(() => unlink(file).catch(() => undefined));
            cleanup.push(() => unlink(file.slice(0, -'.started'.length)).catch(() => undefined));
            await expect
              .poll(() => readFile(file, 'utf8').catch(() => ''), { timeout: 25000 })
              .toBe('started');
          }
          return true;
        },
        recoveryFixture: async (_surface: string, mode: string) => {
          const prompt =
            'E2E_CALCULATOR_RESULT:matrix:' +
            randomUUID() +
            (mode === 'cancelled' ? ':restart' : '');
          const audit = 'e2e/.generated/' + prompt.replaceAll(':', '-') + '.calls';
          cleanup.push(() => unlink(audit).catch(() => undefined));
          return {
            prompt,
            proof: mode === 'cancelled' ? 'Calculation in progress.' : 'Calculation complete.',
            waitForActive: async () => {
              await expect
                .poll(async () => {
                  const response = await fetch(
                    'http://127.0.0.1:' +
                      (process.env.E2E_LABEL_PORT ?? '8889') +
                      '/__e2e/requests',
                  );
                  const rows = (await response.json()).requests as Array<{
                    prompt: string;
                    messages?: Array<{ role: string }>;
                  }>;
                  return rows.some(
                    (row) => row.prompt.includes(prompt) && row.messages?.at(-1)?.role === 'tool',
                  );
                })
                .toBe(true);
            },
            inspect: async (id: string) => {
              const provider = async () => {
                const result = await fetch(
                  'http://127.0.0.1:' + (process.env.E2E_LABEL_PORT ?? '8889') + '/__e2e/requests',
                );
                const rows = (await result.json()).requests as Array<{
                  prompt: string;
                  cancelled?: boolean;
                }>;
                return rows.some((row) => row.prompt.includes(prompt) && row.cancelled);
              };
              if (mode === 'cancelled')
                await expect
                  .poll(provider)
                  .toBe(true)
                  .catch(() => {
                    throw Error('Receipt: provider did not confirm cancelled network request.');
                  });
              const ledger = () =>
                withMongo(async (db) =>
                  db
                    .collection('transactions')
                    .find({ messageId: id }, { projection: { _id: 1, tokenType: 1, rawAmount: 1 } })
                    .sort({ _id: 1 })
                    .toArray(),
                );
              if (mode === 'completed')
                await expect
                  .poll(async () => (await ledger()).length)
                  .toBeGreaterThan(0)
                  .catch(() => {
                    throw Error('Receipt: no billing rows found for completed stream ID.');
                  });
              const lines = await readFile(audit, 'utf8').catch(() => {
                throw Error('Receipt: calculator execution audit missing.');
              });
              return {
                tools: lines.trim().split('\n').length,
                cancelled: await provider(),
                charges: await ledger(),
              };
            },
          };
        },
        verifyCancellation: async (surface: string, marker: string) => {
          if (surface === 'registered-worker') {
            await expect.poll(() => output.includes('cancelled ' + marker)).toBe(true);
          } else {
            const file = 'e2e/.generated/matrix-cancel-' + marker;
            cleanup.push(() => unlink(file).catch(() => undefined));
            cleanup.push(() => unlink(file + '.started').catch(() => undefined));
            await expect.poll(() => readFile(file, 'utf8').catch(() => '')).toBe('aborted');
          }
          return true;
        },
        slowPrompt: 'E2E_SLOW_REPLY:matrix-',
        background: process.env.E2E_ACCEPTANCE_BACKGROUND === 'true',
      });
      const serialized = JSON.stringify(report, null, 2);
      await info.attach('remote-acceptance', { body: serialized, contentType: 'application/json' });
      if (process.env.E2E_ACCEPTANCE_REPORT)
        await writeFile(process.env.E2E_ACCEPTANCE_REPORT, serialized);
      await info.attach('registered-worker-lifecycle', {
        body: output
          .split('\n')
          .filter((line) => /^(?:accepted |started |cancelled )/.test(line))
          .join('\n'),
        contentType: 'text/plain',
      });
      expect(output).toContain('accepted ');
      expect(report.failed, serialized).toBe(0);
      if (
        process.env.E2E_ACCEPTANCE_BACKGROUND === 'true' &&
        process.env.TRUST_TENANT_HEADER === 'true'
      )
        expect(report.complete, serialized).toBe(true);
    } finally {
      if (proc.exitCode == null) {
        proc.kill('SIGTERM');
        await stopped;
      }
    }
  } finally {
    for (const dispose of cleanup.reverse()) await dispose();
    await cleanupUser(profile);
    await foreign.dispose();
    await owner.dispose();
  }
});
