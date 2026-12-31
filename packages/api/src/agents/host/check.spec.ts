import express from 'express';
import { createServer } from 'node:http';
import { logger, getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { SubmissionChecker, SubmissionHost } from '../hooks/source';
import { createSubmissionAsker, createSubmissionRouter, SUBMISSION_PATH } from './check';
import { admitSubmission, setSubmissionHost } from '../hooks/submission';
import { DeploymentPluginRegistry } from '~/plugins/deployment';
import { setPluginHookSource } from '../hooks/source';

const token = 'service-token-'.repeat(4);
const message = { prompt: 'hello', sessionId: 'chat-1', userId: 'user-1', canAsk: true };
const asked = { ...message, hooks: ['a'] };
const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>();

let server: Server;
let ask: SubmissionHost;
let seen: string | undefined;

/** The plugins of the agent host. */
const install = (names: string[], registry = new DeploymentPluginRegistry(null)) =>
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    checkSubmission: checker,
    fingerprint: () => registry.fingerprint(),
    requiresGuards: () => registry.requireGuards,
    submissionPlugins: () => ({
      limitMs: 5_000,
      onGuardFailure: registry.onGuardFailure,
      unanswered: names.map((plugin) => ({ plugin, failures: [{}], notes: [] })),
    }),
  });

beforeEach(async () => {
  checker.mockReset();
  install(['a']);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    seen = req.headers.authorization;
    next();
  });
  app.use(createSubmissionRouter());
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  ask = createSubmissionAsker({ host: { url: `http://127.0.0.1:${port}`, token } } as Parameters<
    typeof createSubmissionAsker
  >[0]);
});

afterEach(async () => {
  jest.restoreAllMocks();
  setSubmissionHost(undefined);
  setPluginHookSource(undefined);
  await new Promise((resolve) => server.close(resolve));
});

describe('a message checked by the agent host', () => {
  it.each([
    { ok: true, context: [{ plugin: 'a', text: 'note' }] },
    { ok: false, code: 'prompt_refused', plugin: 'a', reason: 'no' },
    { ok: false, code: 'prompt_check_failed', plugin: 'a', canSend: true, slow: true },
  ] as const)('brings back the verdict %j', async (verdict) => {
    checker.mockResolvedValue({ ...verdict } as Awaited<ReturnType<SubmissionChecker>>);
    await expect(ask(asked, AbortSignal.timeout(5_000))).resolves.toEqual(verdict);
    expect(checker.mock.calls[0][0]).toEqual(message);
    expect(seen).toBe(`Bearer ${token}`);
  });

  it('rejects when the check breaks, and says nothing of the message', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation();
    checker.mockRejectedValue(new Error('hello leaked'));
    await expect(ask(asked, AbortSignal.timeout(5_000))).rejects.toThrow('status 500');
    expect(JSON.stringify(error.mock.calls)).not.toContain('hello');
  });

  it('ends the check when the web process stops waiting', async () => {
    const ended = new Promise<void>((resolve) => {
      checker.mockImplementation(
        (_, signal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => {
              resolve();
              reject(signal.reason);
            }),
          ),
      );
    });
    jest.spyOn(logger, 'error').mockImplementation();
    await expect(ask(asked, AbortSignal.timeout(100))).rejects.toThrow();
    await ended;
  });

  it('checks messages from an older web process during an update', async () => {
    install(['a'], new DeploymentPluginRegistry(null, [], 'deny', true));
    checker.mockResolvedValue({ ok: true, context: [] });
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${SUBMISSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(asked),
    });
    expect(await response.json()).toEqual({ ok: true, context: [] });
  });

  it('takes nothing but the text and the ids', async () => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${SUBMISSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...asked, original: 'sealed' }),
    });
    expect(response.status).toBe(400);
    expect(checker).not.toHaveBeenCalled();
  });

  it.each([
    ['none', []],
    ['another one', ['b']],
    ['one more', ['a', 'b']],
    ['two hooks of it', ['a', 'a']],
  ])('counts as failed when the agent host has %s of the plugins', async (_, names) => {
    install(names);
    jest.spyOn(logger, 'warn').mockImplementation();
    await expect(ask(asked, AbortSignal.timeout(5_000))).rejects.toThrow('status 409');
    expect(checker).not.toHaveBeenCalled();
  });

  it('does not mind their order', async () => {
    install(['b', 'a']);
    checker.mockResolvedValue({ ok: true, context: [] });
    await expect(ask({ ...asked, hooks: ['a', 'b'] }, AbortSignal.timeout(5_000))).resolves.toEqual(
      { ok: true, context: [] },
    );
  });

  it.each([
    ['the failure rule', 'allow', false, false, 5000, false],
    ['guards required by the web process', 'deny', true, false, 1000, false],
    ['guards required by the agent host', 'deny', false, true, 1000, false],
    ['matching settings', 'deny', true, true, 5000, true],
    ['optional guards with different timeouts', 'deny', false, false, 1000, true],
  ] as const)('checks %s before returning a verdict', async (_, rule, web, host, timeout, ok) => {
    checker.mockResolvedValue({ ok: true, context: [] });
    jest.spyOn(logger, 'error').mockImplementation();
    jest.spyOn(logger, 'warn').mockImplementation();
    install(['a'], new DeploymentPluginRegistry(null, [], 'deny', web, 5000));
    setSubmissionHost(ask);
    const answer = admitSubmission(
      { sessionId: 'chat-1', text: 'hello', quotes: undefined, canAsk: true },
      undefined,
    );
    install(['a'], new DeploymentPluginRegistry(null, [], rule, host, timeout));
    await expect(answer).resolves.toMatchObject(
      ok
        ? { ok: true, pluginContext: [] }
        : { ok: false, body: { code: 'plugin_check_failed', canSend: false } },
    );
  });

  it('runs for the tenant and the person who sent the message', async () => {
    let tenant: string | undefined;
    checker.mockImplementation(async () => {
      tenant = getTenantId();
      return { ok: true, context: [] };
    });
    await tenantStorage.run({ tenantId: 'tenant-1' }, async () =>
      ask(asked, AbortSignal.timeout(5_000)),
    );
    expect(tenant).toBe('tenant-1');
  });
});

describe('any other answer', () => {
  const reply = (status: number, body: string) => {
    const fetched = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(body, { status }));
    return fetched;
  };

  it.each([
    [404, '{}'],
    [503, '{"error":{"message":"The model is unavailable","type":"server_error"}}'],
    [201, '{"ok":true,"context":[]}'],
    [200, '{"ok":true}'],
    [200, 'not JSON'],
    [200, `{"ok":true,"context":[]}${' '.repeat(4 * 1024 * 1024)}`],
  ])('with status %d counts as failed, and is not asked for again', async (status, body) => {
    const fetched = reply(status, body);
    await expect(ask(asked, AbortSignal.timeout(5_000))).rejects.toThrow();
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});
