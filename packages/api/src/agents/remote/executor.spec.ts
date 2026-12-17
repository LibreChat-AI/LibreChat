import type {
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
} from './ports';
import type { ChatCompletionRunEnvelope } from '../envelope';
import type { RemoteChatHelpers } from './chat';
import type { AgentRunScope } from './host';
import { createRemoteAgentExecutor } from './executor';
import * as api from '~/index';

type Caller = { id?: string; role?: string | null; tenantId?: string | null };

const isSubagentOwnerAdmissible = jest.fn(async () => true);
const deps = { db: { isSubagentOwnerAdmissible } } as unknown as RemoteAgentDeps;

function createEnvelope(
  principal: ChatCompletionRunEnvelope['principal'],
  payload: Partial<ChatCompletionRunEnvelope['payload']> = {},
): ChatCompletionRunEnvelope {
  return {
    version: 1,
    protocol: 'chat.completions',
    requestId: 'request-1',
    receivedAt: 1,
    principal,
    payload: { model: 'agent-1', messages: [{ role: 'user', content: 'Hi' }], ...payload },
  };
}

/** `tenantId` is the one the request was authenticated for. */
function createHost({ id, role, tenantId }: Caller, config: object = {}) {
  const services = {
    user: { id, role },
    tenantId,
    appConfig: config,
    openRecord: jest.fn(),
    balance: { admit: jest.fn() },
  };
  const output = { error: jest.fn(), executionError: jest.fn(), connection: {} };
  return {
    services,
    output,
    host: {
      services: services as unknown as RemoteAgentServices,
      output: output as unknown as RemoteChatOutput,
    } satisfies RemoteAgentHost<RemoteChatOutput>,
  };
}

function createExecutor(overrides: Partial<RemoteChatHelpers> = {}) {
  const executeAgentRun = jest.fn(async () => undefined);
  const helpers = { ...api, executeAgentRun, ...overrides } as unknown as RemoteChatHelpers;
  return { executeAgentRun, executor: createRemoteAgentExecutor(deps, helpers) };
}

const principal = { userId: 'user-1', role: 'USER', tenantId: 'tenant-1' };
const caller = { id: 'user-1', role: 'USER', tenantId: 'tenant-1' };

describe('createRemoteAgentExecutor', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each<[string, Caller]>([
    ['another user', { ...caller, id: 'user-2' }],
    ['no user', { ...caller, id: undefined }],
    ['another role', { ...caller, role: 'ADMIN' }],
    ['no role', { ...caller, role: undefined }],
    ['another tenant', { ...caller, tenantId: 'tenant-2' }],
    ['no tenant', { ...caller, tenantId: undefined }],
  ])('refuses a host of %s before the run does anything', async (_name, other) => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(other);

    await expect(executor.chat(createEnvelope(principal), host)).rejects.toThrow(
      'must be executed by a host of the caller it is for',
    );

    expect(executeAgentRun).not.toHaveBeenCalled();
    expect(services.openRecord).not.toHaveBeenCalled();
    expect(output.error).not.toHaveBeenCalled();
  });

  it.each<[string, ChatCompletionRunEnvelope['principal'], Caller]>([
    ['neither role nor tenant', { userId: 'user-1' }, { id: 'user-1' }],
    ['both recorded as null', { userId: 'user-1' }, { id: 'user-1', role: null, tenantId: null }],
  ])(
    'accepts a caller with %s, and refuses an envelope that claims one',
    async (_name, plain, bare) => {
      const { executor, executeAgentRun } = createExecutor();

      await executor.chat(createEnvelope(plain), createHost(bare).host);
      expect(executeAgentRun).toHaveBeenCalledTimes(1);

      await expect(
        executor.chat(createEnvelope({ ...plain, role: 'ADMIN' }), createHost(bare).host),
      ).rejects.toThrow('must be executed by a host');
      await expect(
        executor.chat(createEnvelope({ ...plain, tenantId: 'tenant-1' }), createHost(bare).host),
      ).rejects.toThrow('must be executed by a host');
      expect(executeAgentRun).toHaveBeenCalledTimes(1);
    },
  );

  it('settles only once the run has settled, and rejects when its settlement failed', async () => {
    let settle = (_error: Error): void => undefined;
    const { executor } = createExecutor({
      executeAgentRun: () =>
        new Promise((_resolve, reject) => {
          settle = reject;
        }),
    });
    const done = jest.fn();
    const run = executor.chat(createEnvelope(principal), createHost(caller).host);
    const observed = run.catch(done);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();

    settle(new Error('settlement failed'));
    await observed;
    expect(done).toHaveBeenCalledWith(new Error('settlement failed'));
  });

  it('enrolls a run with the fence that refuses the conversations of a deleted owner', async () => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(caller);

    await executor.chat(createEnvelope(principal, { conversation_id: 'convo-1' }), host);

    expect(executeAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'convo-1',
        connection: output.connection,
        balance: services.balance,
        isPrincipalActive: isSubagentOwnerAdmissible,
      }),
    );
    expect(services.openRecord).toHaveBeenCalledWith(
      expect.objectContaining({ entry: 'chat_completions', background: false }),
    );
  });

  it.each([
    ['filters', { filters: { messages: { pii: { starterPatterns: ['sk_prefix'] } } } }],
    ['messageFilter', { messageFilter: { pii: { starterPatterns: ['sk_prefix'] } } }],
  ])('refuses filtered content under %s before the run is enrolled', async (name, config) => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(caller, config);
    const messages = [{ role: 'user' as const, content: `sk-${'a1'.repeat(24)}` }];

    await executor.chat(createEnvelope(principal, { messages }), host);

    expect(output.error).toHaveBeenCalledWith(
      400,
      expect.any(String),
      'invalid_request_error',
      name === 'filters' ? 'content_filter_block' : 'message_filter_pii_block',
    );
    expect(services.openRecord).not.toHaveBeenCalled();
    expect(executeAgentRun).not.toHaveBeenCalled();
  });

  it('answers an unknown agent itself and prepares nothing for it', async () => {
    const setUpRemoteAgentRun = jest.fn();
    const admitBalance = jest.fn();
    const { executor } = createExecutor({
      setUpRemoteAgentRun,
      admitRemoteAgentRun: async () => ({ ok: false, error: { code: 'agent_not_found' } }),
      executeAgentRun: async ({ execute }) =>
        execute({ signal: new AbortController().signal } as Parameters<typeof execute>[0], {
          admitBalance,
        } satisfies AgentRunScope),
    });
    const { host, output } = createHost(caller);

    await executor.chat(createEnvelope(principal), host);

    expect(output.error).toHaveBeenCalledWith(
      404,
      'Agent not found: agent-1',
      'invalid_request_error',
      'model_not_found',
    );
    expect(setUpRemoteAgentRun).not.toHaveBeenCalled();
    expect(admitBalance).not.toHaveBeenCalled();
  });
});
