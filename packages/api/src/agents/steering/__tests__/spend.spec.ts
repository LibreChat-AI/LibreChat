import OpenAI from 'openai';
import { createHash } from 'node:crypto';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import { createLiveSteerApproval } from '../live';
import { createSteerSpendGate } from '../spend';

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

async function setup({
  bound = scope,
  requested = bound,
  owner = actor,
  expiresAt = Date.now() + 100_000,
  path = 'primary',
  publicGlobalPricing = true,
  reserve = true,
}: {
  bound?: typeof scope;
  requested?: typeof scope;
  owner?: typeof actor;
  expiresAt?: number;
  path?: 'primary' | 'tool' | 'subagent' | 'fallback' | 'auxiliary';
  publicGlobalPricing?: boolean;
  reserve?: boolean;
} = {}) {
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
  const access = { agentId, tenantId: actor.tenantId, allowed: true };
  const readAccess = jest.fn(async () => access);
  const approval = await createLiveSteerApproval(actor, bound, expiresAt, {
    store: { getJob: async () => job },
    readAccess,
    readExecution: () => ({
      ...bound,
      userId: actor.id,
      tenantId: actor.tenantId,
      signal: new AbortController().signal,
    }),
  });
  if (!approval.ok) throw new Error(approval.code);
  const reservation = jest.fn((_ceiling: number) => reserve);
  const requests: { url: string; body: unknown; redirect: string }[] = [];
  const send = jest.fn(async (request: Request) => {
    expect(reservation).toHaveBeenCalledWith(requested.maxSpendMicrousd);
    requests.push({ url: request.url, body: await request.json(), redirect: request.redirect });
    return Response.json({ id: 'recorded' });
  });
  const configuration = createSteerSpendGate(owner, requested, expiresAt, {
    apiKey,
    consume: approval.consume,
    attest: () => ({ path, publicGlobalPricing }),
    reserve: reservation,
    send,
  });
  const call = (
    data: object = body,
    target = url,
    headers: Record<string, string> = {},
    options: RequestInit = {},
  ) =>
    configuration.fetch(target, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: { authorization: `Bearer ${apiKey}`, 'x-stainless-retry-count': '0', ...headers },
      ...options,
    });
  return { call, configuration, requests, reservation, send, readAccess, job };
}

it('reserves the full approved ceiling before the real SDK sends one sealed request', async () => {
  const { configuration, requests, reservation, call } = await setup();
  const client = new OpenAI({
    ...configuration,
    baseURL: 'https://api.openai.com/v1',
    apiKey,
    organization: null,
    project: null,
  });
  await expect(client.chat.completions.create(body)).resolves.toMatchObject({ id: 'recorded' });
  await expect(call()).rejects.toMatchObject({ code: 'SPEND_USED' });
  expect(reservation.mock.calls).toEqual([[410_000]]);
  expect(requests).toEqual([{ url, body, redirect: 'error' }]);
});

it('admits at the exact provider bound and rejects one microdollar less', async () => {
  const max = { ...body, max_completion_tokens: 128_000 };
  const at = await setup({ bound: { ...scope, maxSpendMicrousd: 1_560_000 } });
  await expect(at.call(max)).resolves.toBeInstanceOf(Response);
  const below = await setup({ bound: { ...scope, maxSpendMicrousd: 1_559_999 } });
  await expect(below.call(max)).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
  expect(below.send).not.toHaveBeenCalled();
  expect(below.reservation).not.toHaveBeenCalled();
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
])('rejects out-of-scope serialized fields: %j', async (patch) => {
  const { call, reservation, send } = await setup();
  await expect(call({ ...body, ...patch })).rejects.toMatchObject({ code: 'SPEND_PAYLOAD' });
  expect(reservation).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(['tool', 'subagent', 'fallback', 'auxiliary'] as const)(
  'rejects the owner-attested %s path even with identical wire bytes',
  async (path) => {
    const { call, reservation, send } = await setup({ path });
    await expect(call()).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
    expect(reservation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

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
    const { call, reservation, send } = await setup();
    await expect(call(body, target, headers)).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
    expect(reservation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it('rejects unverified prices, stale identity, unapproved text, and reservation refusal', async () => {
  const unpriced = await setup({ publicGlobalPricing: false });
  await expect(unpriced.call()).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
  const stale = await setup();
  stale.job.providerExecutionOwnerId = 'replacement';
  await expect(stale.call()).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const mismatch = await setup({ requested: { ...scope, maxSpendMicrousd: 500_000 } });
  await expect(mismatch.call()).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const changed = await setup();
  await expect(
    changed.call({ ...body, messages: [{ role: 'user', content: 'other' }] }),
  ).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  const refused = await setup({ reserve: false });
  await expect(refused.call()).rejects.toMatchObject({ code: 'SPEND_RESERVATION' });
  for (const denied of [unpriced, stale, mismatch, changed, refused]) {
    expect(denied.send).not.toHaveBeenCalled();
  }
});

it('rechecks expiry after approval starts and blocks concurrent calls without reserving', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(10);
  const { call, readAccess, reservation, send } = await setup({ expiresAt: 20 });
  let release = () => {};
  readAccess.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ agentId, tenantId: actor.tenantId, allowed: true });
      }),
  );
  const first = call();
  await expect(call()).rejects.toMatchObject({ code: 'SPEND_USED' });
  now.mockReturnValue(20);
  release();
  await expect(first).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  expect(reservation).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('keeps the reservation on ambiguous transport failure and never retries', async () => {
  const { call, configuration, send, reservation } = await setup();
  send.mockRejectedValueOnce(new Error('ambiguous timeout'));
  const client = new OpenAI({
    ...configuration,
    baseURL: 'https://api.openai.com/v1',
    apiKey,
    organization: null,
    project: null,
  });
  await expect(client.chat.completions.create(body)).rejects.toBeInstanceOf(
    OpenAI.APIConnectionError,
  );
  await expect(call()).rejects.toMatchObject({ code: 'SPEND_USED' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(reservation.mock.calls).toEqual([[410_000]]);
});

it('rejects malformed Unicode that would hash like a different approved character', async () => {
  const bound = { ...scope, digest: createHash('sha256').update('\uFFFD').digest('hex') };
  const { call, send, reservation } = await setup({ bound });
  await expect(
    call({ ...body, messages: [{ role: 'user', content: '\uD800' }] }),
  ).rejects.toMatchObject({ code: 'SPEND_APPROVAL' });
  expect(send).not.toHaveBeenCalled();
  expect(reservation).not.toHaveBeenCalled();
});

it('rejects an expired or cancelled call before consuming approval', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(10);
  const expired = await setup({ expiresAt: 20 });
  const cancelled = await setup({ expiresAt: 30 });
  now.mockReturnValue(20);
  await expect(expired.call()).rejects.toMatchObject({ code: 'SPEND_EXPIRED' });
  await expect(
    cancelled.call(body, url, {}, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ code: 'SPEND_ROUTE' });
  for (const denied of [expired, cancelled]) {
    expect(denied.readAccess).toHaveBeenCalledTimes(1);
    expect(denied.reservation).not.toHaveBeenCalled();
    expect(denied.send).not.toHaveBeenCalled();
  }
});

it('does not send or reserve when cancellation wins during approval revalidation', async () => {
  const { call, readAccess, reservation, send } = await setup();
  const controller = new AbortController();
  readAccess.mockImplementationOnce(async () => {
    controller.abort();
    return { agentId, tenantId: actor.tenantId, allowed: true };
  });
  await expect(call(body, url, {}, { signal: controller.signal })).rejects.toMatchObject({
    code: 'SPEND_ROUTE',
  });
  expect(reservation).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('does not repeat a reserved request when the SDK receives a retryable response', async () => {
  const { configuration, send, reservation } = await setup();
  const client = new OpenAI({
    ...configuration,
    baseURL: 'https://api.openai.com/v1',
    apiKey,
    organization: null,
    project: null,
  });
  send.mockResolvedValueOnce(
    Response.json(
      { error: { message: 'try again' } },
      { status: 429, headers: { 'retry-after': '0' } },
    ),
  );
  await expect(client.chat.completions.create(body)).rejects.toBeInstanceOf(OpenAI.RateLimitError);
  expect(send).toHaveBeenCalledTimes(1);
  expect(reservation.mock.calls).toEqual([[410_000]]);
});
