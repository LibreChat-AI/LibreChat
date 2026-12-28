import { FileSources } from 'librechat-data-provider';
import { initializeModel, Providers } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { OpenAIClientOptions } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import {
  applySessionSpend,
  createSessionSpend,
  createSessionRunBudgetReader,
  isSessionSpendProtected,
  sessionBudgetFailure,
  sessionRunBudgetPolicy,
} from './budget';
import { asTurn } from '~/agents/chat/turn.helper';

const model = 'gpt-4o-mini-2024-07-18';
const url = 'https://api.openai.com/v1/chat/completions';
const ceiling = 19_300;
const input = (overrides = {}) => ({
  method: 'POST',
  body: JSON.stringify({
    model,
    stream: false,
    messages: [{ role: 'user', content: 'Hello' }],
    max_tokens: 100,
    ...overrides,
  }),
});

function fixture(onReserved?: () => Promise<void>) {
  let remaining = ceiling;
  const ledger = {
    openRunBudget: jest.fn(async () => {}),
    reserveRunSpend: jest.fn(async (_id: string, _call: string, held: number) => {
      if (held > remaining) return false;
      remaining -= held;
      return true;
    }),
    settleRunSpend: jest.fn(async (_id: string, _call: string, held: number, used: number) => {
      remaining += held - used;
    }),
  };
  const pricing = {
    getMultiplier: ({ tokenType }: { tokenType?: string }) => (tokenType === 'prompt' ? 0.15 : 0.6),
    getCacheMultiplier: () => 0.075,
  };
  const transport = jest.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({
      model,
      id: 'chatcmpl-test',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 50 },
      },
    }),
  );
  const spend = () =>
    createSessionSpend(
      { id: 'stable', ceiling, required: true },
      ledger,
      pricing,
      transport,
      onReserved,
    );
  return { spend, transport, ledger };
}

it('reserves before the first provider call and settles against reported cached and output tokens', async () => {
  const arm = jest.fn(async () => {});
  const { spend, ledger, transport } = fixture(arm);
  const call = spend();
  await call(url, input());
  expect(ledger.reserveRunSpend.mock.invocationCallOrder[0]).toBeLessThan(
    arm.mock.invocationCallOrder[0],
  );
  expect(arm.mock.invocationCallOrder[0]).toBeLessThan(transport.mock.invocationCallOrder[0]);
  expect(ledger.reserveRunSpend).toHaveBeenCalledWith('stable', expect.any(String), 19_260);
  expect(ledger.reserveRunSpend.mock.invocationCallOrder[0]).toBeLessThan(
    transport.mock.invocationCallOrder[0],
  );
  expect(ledger.settleRunSpend).toHaveBeenCalledWith('stable', expect.any(String), 19_260, 18);
  expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toMatchObject({
    max_completion_tokens: 100,
    service_tier: 'default',
  });
  await expect(call(url, input())).resolves.toMatchObject({ ok: true });
});

it('does not spend again after a lost provider response, including on a rebuilt run', async () => {
  const { spend, ledger, transport } = fixture();
  transport.mockRejectedValueOnce(new Error('lost response'));
  await expect(spend()(url, input())).rejects.toThrow('lost response');
  await expect(spend()(url, input())).rejects.toMatchObject({
    code: 'SESSION_RUN_BUDGET_EXHAUSTED',
  });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(ledger.settleRunSpend).not.toHaveBeenCalled();
});

it('keeps the whole hold if usage is missing and refuses an unbounded wire request before transport', async () => {
  const { spend, ledger, transport } = fixture();
  const call = spend();
  await expect(call(url, input({ n: 2 }))).rejects.toMatchObject({
    code: 'SESSION_RUN_BUDGET_UNAVAILABLE',
  });
  expect(ledger.reserveRunSpend).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  transport.mockResolvedValueOnce(Response.json({ model }));
  await expect(call(url, input())).rejects.toMatchObject({
    code: 'SESSION_RUN_BUDGET_UNAVAILABLE',
  });
  expect(ledger.settleRunSpend).not.toHaveBeenCalled();
});

it('pins trusted deliveries across generation attempts and ignores browser budget fields', () => {
  const owner = { user: 'owner', tenant: 'tenant', stream: 'stream', createdAt: 1, existing: true };
  const body = { sessionRunBudget: { id: 'delivery', ceiling } };
  const req = { ...asTurn({ triggered: true }), body };
  const first = sessionRunBudgetPolicy(req, ceiling, owner);
  expect(first).toMatchObject({ ceiling, required: true });
  expect(sessionRunBudgetPolicy(req, undefined, { ...owner, createdAt: 2 })).toEqual(first);
  expect(sessionRunBudgetPolicy(req, ceiling + 1, { ...owner, createdAt: 2 })).toEqual(first);
  expect(() => sessionRunBudgetPolicy(req, ceiling - 1, owner)).toThrow(
    'Spend protection is unavailable',
  );
  expect(sessionRunBudgetPolicy({ body }, undefined, owner)).toBeUndefined();
  expect(
    isSessionSpendProtected({ sessionBudgetExecutionId: 'old', providerExecutionId: 'new' }),
  ).toBe(false);
});

it('protects an owner without a tenant, under an id of their own', () => {
  const owner = { user: 'owner', stream: 'stream', createdAt: 1, existing: true };
  const req = {
    ...asTurn({ triggered: true }),
    body: { sessionRunBudget: { id: 'delivery', ceiling } },
  };
  const solo = sessionRunBudgetPolicy(req, ceiling, owner);
  expect(solo).toMatchObject({ ceiling, required: true });
  expect(solo?.id).not.toBe(sessionRunBudgetPolicy(req, ceiling, { ...owner, tenant: 't' })?.id);
});

it('uses the guarded fetch in the real SDK, including when the graph requests a stream', async () => {
  const { spend, ledger, transport } = fixture();
  const options: OpenAIClientOptions = { model, apiKey: 'test-key', maxTokens: 100 };
  applySessionSpend(options, spend());
  const client = initializeModel({ provider: Providers.OPENAI, clientOptions: options });
  const chunks = [];
  for await (const chunk of await client.stream([new HumanMessage('Hello')])) chunks.push(chunk);
  expect(chunks).toHaveLength(1);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(ledger.settleRunSpend).toHaveBeenCalledTimes(1);
  await expect(client.invoke([new HumanMessage('Hello')])).resolves.toBeDefined();
  await expect(client.invoke([new HumanMessage('Hello')])).resolves.toBeDefined();
  try {
    await client.invoke([new HumanMessage('Hello')]);
    throw new Error('Expected exhaustion');
  } catch (error) {
    expect(sessionBudgetFailure(error)).toBe('{"type":"session_run_budget_exhausted"}');
  }
  expect(transport).toHaveBeenCalledTimes(3);
});

it('reads the current operator ceiling with fail-closed config loading', async () => {
  const config: AppConfig = { config: {}, fileStrategy: FileSources.local, imageOutputType: 'png' };
  const load = jest.fn(async () => config);
  load.mockResolvedValueOnce({ ...config, endpoints: { agents: { sessionRunBudget: ceiling } } });
  const unavailable = new Error('config unavailable');
  load.mockRejectedValueOnce(unavailable);
  const read = createSessionRunBudgetReader(load);

  await expect(read()).resolves.toBe(ceiling);
  await expect(read()).rejects.toBe(unavailable);
  await expect(read()).resolves.toBeUndefined();
  expect(load.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [{ baseOnly: true, failClosed: true }]),
  );
});
