import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { EModelEndpoint } from 'librechat-data-provider';
import { createTxMethods } from '@librechat/data-schemas';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import { createSteerRunSpend, createSteerModel, resolveSteerBillingRates } from '../spend';
import { matchModelName, findMatchingPattern } from '~/utils/tokens';
import { toBillingTokenConfig } from '~/endpoints/custom/initialize';
import { createLiveSteerApproval } from '../live';

const pricing = createTxMethods(mongoose, {
  matchModelName: (model, endpoint) => matchModelName(model, endpoint as EModelEndpoint),
  findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
});
const url = 'https://api.openai.com/v1/chat/completions';
const agentId = 'agent_saved';
const model = 'gpt-5.4-mini-2026-03-17';
const text = 'Approved instruction.';
const apiKey = 'test-key';
const actor = { id: 'user', tenantId: 'tenant' };
const scope = {
  conversationId: 'conversation',
  agentId,
  createdAt: 1,
  executionId: 'execution',
  executionOwnerId: 'owner',
  provider: 'openAI',
  model,
  digest: createHash('sha256').update(text).digest('hex'),
  maxSpendMicrousd: 410_000,
};
const body = {
  model,
  messages: [{ role: 'user' as const, content: text }],
  max_completion_tokens: 100,
  service_tier: 'default' as const,
};

const initial = { ...body, messages: [{ role: 'user', content: 'Original turn' }] };
const initialBound = 204_450;

async function setup({
  bound = scope,
  requested = bound,
  expiresAt = Date.now() + 100_000,
  limits = {
    initialMicrousd: initialBound,
    runMicrousd: initialBound + requested.maxSpendMicrousd,
  },
  endpointTokenConfig,
  start = true,
  overrides = {},
}: {
  bound?: typeof scope;
  requested?: typeof scope;
  expiresAt?: number;
  limits?: { initialMicrousd: number; runMicrousd: number };
  endpointTokenConfig?: Parameters<typeof createSteerRunSpend>[2]['endpointTokenConfig'];
  start?: boolean;
  overrides?: Partial<Pick<typeof scope, 'agentId' | 'provider' | 'model'>>;
} = {}) {
  const controller = new AbortController();
  const execution = {
    ...scope,
    userId: actor.id,
    tenantId: actor.tenantId,
    signal: controller.signal,
  };
  const job: SerializableJobData = {
    streamId: scope.conversationId,
    conversationId: scope.conversationId,
    userId: actor.id,
    tenantId: actor.tenantId,
    status: 'running',
    syncSent: false,
    createdAt: scope.createdAt,
    agent_id: agentId,
    endpoint: 'agents',
    generationProtocolVersion: 2,
    providerExecutionId: scope.executionId,
    providerExecutionStartedId: scope.executionId,
    providerExecutionOwnerId: scope.executionOwnerId,
    providerDrained: false,
    providerAbortReady: true,
  };
  const readAccess = jest.fn(async () => ({ agentId, tenantId: actor.tenantId, allowed: true }));
  const approval = await createLiveSteerApproval(actor, bound, expiresAt, {
    store: { getJob: async () => job },
    readAccess,
    readExecution: () => execution,
  });
  if (!approval.ok) throw new Error(approval.code);
  const consume = jest.fn(approval.consume);
  const route: NonNullable<ReturnType<Parameters<typeof createSteerRunSpend>[2]['attest']>> = {
    path: 'primary',
    noTransportReplay: true,
  };
  const send = jest.fn(async (_request: Request) => Response.json({ id: 'recorded' }));
  const run = createSteerRunSpend({ ...execution, ...overrides }, limits, {
    apiKey,
    pricing,
    endpointTokenConfig,
    attest: () => route,
    send,
  });
  const continuation = { scope: requested, expiresAt, consume };
  const configuration = run.continuation(continuation);
  const call = (
    config: typeof configuration,
    data: object,
    target = url,
    options: RequestInit = {},
  ) =>
    config.fetch(target, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: { authorization: `Bearer ${apiKey}`, 'x-stainless-retry-count': '0' },
      ...options,
    });
  const startRun = (data: object = initial, target?: string, options?: RequestInit) =>
    call(run.initial, data, target, options);
  if (start) await startRun();
  return {
    startRun,
    configuration,
    run,
    continuation,
    send,
    consume,
    readAccess,
    job,
    route,
    controller,
    next: (data: object = body, target?: string, options?: RequestInit) =>
      call(configuration, data, target, options),
  };
}

it('accounts for initial spend before a separate approval can authorize one continuation', async () => {
  const { startRun, next, send, consume, run, continuation } = await setup({ start: false });
  await startRun();
  expect(consume).not.toHaveBeenCalled();
  await next();
  expect(consume).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(consume.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[1]);
  expect(await send.mock.calls[0][0].json()).toEqual(initial);
  expect(await send.mock.calls[1][0].json()).toEqual(body);
  expect(send.mock.calls[1][0].redirect).toBe('error');
  await expect(startRun()).rejects.toMatchObject({ code: 'SPEND_USED' });
  await expect(next()).rejects.toMatchObject({ code: 'SPEND_USED' });
  expect(() => run.continuation(continuation)).toThrow('SPEND_USED');
});

it.each([{ agentId: 'openAI__model' }, { provider: 'azureOpenAI' }, { model: 'gpt-5.4-mini' }])(
  'rejects an unsupported execution before issuing a model slot: %j',
  async (overrides) => {
    await expect(setup({ start: false, overrides })).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
  },
);

it('does not spend when the approved ceiling is below the serialized continuation bound', async () => {
  const max = { ...body, max_completion_tokens: 128_000 };
  const at = await setup({ bound: { ...scope, maxSpendMicrousd: 780_000 } });
  await expect(at.next(max)).resolves.toBeInstanceOf(Response);
  const below = await setup({ bound: { ...scope, maxSpendMicrousd: 779_999 } });
  await expect(below.next(max)).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  expect(below.consume).not.toHaveBeenCalled();
  expect(below.send).toHaveBeenCalledTimes(1);
});

it('rejects one microdollar below the initial bound or remaining approved spend', async () => {
  const initial = await setup({
    start: false,
    limits: { initialMicrousd: initialBound - 1, runMicrousd: 1_000_000 },
  });
  await expect(initial.startRun()).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  expect(initial.send).not.toHaveBeenCalled();
  const continuation = await setup({
    limits: {
      initialMicrousd: initialBound,
      runMicrousd: initialBound + scope.maxSpendMicrousd - 1,
    },
  });
  await expect(continuation.next()).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  expect(continuation.consume).not.toHaveBeenCalled();
  expect(continuation.send).toHaveBeenCalledTimes(1);
});

it('never borrows the approval to cover an unstarted or ambiguous initial attempt', async () => {
  const unstarted = await setup({ start: false });
  await expect(unstarted.next()).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  expect(unstarted.send).not.toHaveBeenCalled();
  const failed = await setup({ start: false });
  failed.send.mockRejectedValueOnce(new Error('ambiguous timeout'));
  await expect(failed.startRun()).rejects.toThrow('ambiguous timeout');
  await expect(failed.next()).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  await expect(failed.startRun()).rejects.toMatchObject({ code: 'SPEND_USED' });
  expect(failed.send).toHaveBeenCalledTimes(1);
  expect(failed.consume).not.toHaveBeenCalled();
});

it.each([
  { model: 'gpt-5.4-mini' },
  { max_completion_tokens: undefined },
  { max_completion_tokens: 128_001 },
  { max_completion_tokens: 0 },
  { max_tokens: 200 },
  { n: 2 },
  { service_tier: 'auto' },
  { tools: [] },
  { functions: [] },
  { web_search_options: {} },
  { prediction: { type: 'content', content: text } },
  { modalities: ['audio'] },
  { messages: [{ role: 'user', content: [{ type: 'text', text }] }] },
  { messages: [...body.messages, { role: 'tool', content: 'tools' }] },
])('rejects unsupported wire payload on either slot: %j', async (patch) => {
  const cold = await setup({ start: false });
  await expect(cold.startRun({ ...initial, ...patch })).rejects.toMatchObject({
    code: 'SPEND_PAYLOAD',
  });
  expect(cold.send).not.toHaveBeenCalled();
  const warm = await setup();
  await expect(warm.next({ ...body, ...patch })).rejects.toMatchObject({ code: 'SPEND_PAYLOAD' });
  expect(warm.consume).not.toHaveBeenCalled();
  expect(warm.send).toHaveBeenCalledTimes(1);
});

it.each(['tool', 'subagent', 'fallback', 'auxiliary'] as const)(
  'rejects the %s path even with approved wire bytes',
  async (path) => {
    const { next, consume, send, route } = await setup();
    route.path = path;
    await expect(next()).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
    expect(consume).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it('rejects a transport with unverified replay behavior', async () => {
  const { startRun, send, route } = await setup({ start: false });
  route.noTransportReplay = false;
  await expect(startRun()).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
  expect(send).not.toHaveBeenCalled();
});

it('uses the billing fallback for an unknown model', () => {
  expect(resolveSteerBillingRates('unlisted-example', 'gateway', 272_000, pricing)).toEqual({
    input: pricing.defaultRate,
    output: pricing.defaultRate,
  });
});

it('resolves exact and wildcard overrides with billing cache rates', () => {
  const config = toBillingTokenConfig({
    '*': { prompt: 1, completion: 3, cacheRead: 0.1 },
    [model]: { prompt: 2, completion: 4, cacheWrite: 2.5 },
  });
  expect(resolveSteerBillingRates(model, 'openAI', 272_000, pricing, config)).toEqual({
    input: 2.5,
    output: 4,
  });
  expect(resolveSteerBillingRates('unlisted-example', 'gateway', 272_000, pricing, config)).toEqual(
    {
      input: 1,
      output: 3,
    },
  );
});

it('reserves the higher long-context billing rates', () => {
  expect(resolveSteerBillingRates('gpt-6.2-sol', 'openAI', 300_000, pricing)).toEqual({
    input: 5,
    output: 15,
  });
});

it('allows both legs when billing prices the configured model at zero', async () => {
  const run = await setup({ endpointTokenConfig: { '*': { prompt: 0, completion: 0 } } });
  await expect(run.next()).resolves.toBeInstanceOf(Response);
  expect(run.send).toHaveBeenCalledTimes(2);
});

it.each([
  ['https://api.openai.com/v1/responses', {}],
  ['https://api.openai.com/v1/chat/completions?other=1', {}],
  ['https://proxy.example/v1/chat/completions', {}],
  [url, { 'x-stainless-retry-count': '1' }],
  [url, { 'openai-project': 'other' }],
  [url, { authorization: 'Bearer other' }],
] as [string, Record<string, string>][])(
  'rejects route or header mismatch %s %j',
  async (target, headers) => {
    const { next, consume, send } = await setup();
    await expect(
      next(body, target, {
        headers: { authorization: `Bearer ${apiKey}`, 'x-stainless-retry-count': '0', ...headers },
      }),
    ).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
    expect(consume).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it('rejects replaced owners, mismatched scope, approval ceiling, and text', async () => {
  const stale = await setup();
  stale.job.providerExecutionOwnerId = 'replacement';
  await expect(stale.next()).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const mismatch = await setup({ requested: { ...scope, conversationId: 'other' } });
  await expect(mismatch.next()).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const ceiling = await setup({ requested: { ...scope, maxSpendMicrousd: 500_000 } });
  await expect(ceiling.next()).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const changed = await setup();
  await expect(
    changed.next({ ...body, messages: [{ role: 'user', content: 'other' }] }),
  ).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  for (const denied of [stale, mismatch, ceiling, changed])
    expect(denied.send).toHaveBeenCalledTimes(1);
});

it('rejects malformed Unicode that hashes like a different approved character', async () => {
  const bound = { ...scope, digest: createHash('sha256').update('\uFFFD').digest('hex') };
  const { next, consume } = await setup({ bound });
  await expect(
    next({ ...body, messages: [{ role: 'user', content: '\uD800' }] }),
  ).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  expect(consume).not.toHaveBeenCalled();
});

it('blocks concurrent attempts and owner cancellation during approval revalidation', async () => {
  const { next, readAccess, send, controller } = await setup();
  let release = () => {};
  readAccess.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ agentId, tenantId: actor.tenantId, allowed: true });
      }),
  );
  const pending = next();
  await expect(next()).rejects.toMatchObject({ code: 'SPEND_USED' });
  controller.abort();
  release();
  await expect(pending).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('checks expiry on the continuation without using the approval on the initial turn', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(10);
  const { next, consume, send } = await setup({ expiresAt: 20 });
  now.mockReturnValue(20);
  await expect(next()).rejects.toMatchObject({ code: 'SPEND_EXPIRED' });
  expect(consume).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

it('gates the actual agents SDK Chat Completions serializer, including a retryable 429', async () => {
  const { configuration, run, send } = await setup({ start: false });
  const chunk = {
    id: 'recorded',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
  };
  send.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));
  send.mockResolvedValueOnce(Response.json({ error: { message: 'try again' } }, { status: 429 }));
  const first = createSteerModel(apiKey, 100, run.initial);
  for await (const _ of await first.stream([new HumanMessage('Original turn')])) {
    /* drain */
  }
  const second = createSteerModel(apiKey, 100, configuration);
  await expect(async () => {
    for await (const _ of await second.stream([
      new HumanMessage('Original turn'),
      new AIMessage('answer'),
      new HumanMessage(text),
    ])) {
      /* drain */
    }
  }).rejects.toThrow('429');
  expect(send).toHaveBeenCalledTimes(2);
  expect(await send.mock.calls[1][0].json()).toMatchObject({
    ...body,
    messages: [...initial.messages, { role: 'assistant', content: 'answer' }, ...body.messages],
    stream: true,
    stream_options: { include_usage: true },
    store: false,
  });
});
