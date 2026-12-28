import { HumanMessage } from '@librechat/agents/langchain/messages';
import { Run, Providers, GraphEvents, FakeChatModel } from '@librechat/agents';
import { a2aRuntimeSchema, agentsEndpointSchema } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { RunConfig } from '@librechat/agents';
import {
  createSdkAgentRun,
  resolveSdkAgentBinding,
  applySdkAgentBindingWrite,
  answersWithConfiguredModel,
} from './sdk';
import { agentManagementCreateSchema, projectAgentManagementResponse } from './management';
import { createAgentUsage } from '~/insights/runs';
import { createRun } from './run';

const binding = { id: 'schema-advisor', protocolVersion: 1 as const };
const identity = {
  agentId: 'agent_saved',
  userId: 'authenticated',
  tenantId: 'authorized',
  conversationId: 'conversation',
};
const endpoint = {
  sdkRuntimes: { 'schema-advisor': { module: './approved.cjs', roles: ['ADMIN'] } },
};
function config(): RunConfig {
  return {
    runId: 'run_server',
    skipCleanup: true,
    tokenCounter: () => 1,
    graphConfig: {
      type: 'standard',
      maxContextTokens: 100_000,
      llmConfig: { provider: Providers.OPENAI, streaming: true, apiKey: 'test' },
      tools: [],
    },
  };
}
function args() {
  return { registration: { binding, module: './approved.cjs' }, config: config(), identity };
}

describe('SDK agent registration and native execution', () => {
  it('dispatches the root through the full host path, including isolated-input prebuilding', async () => {
    const factory = jest.fn(async ({ config: cfg }: { config: RunConfig }) => {
      const run = await Run.create(cfg);
      if (!run.Graph) throw new Error('Missing graph');
      run.Graph.overrideModel = new FakeChatModel({ responses: ['Host SDK reply'] });
      return run;
    });
    const deltas: string[] = [];
    const run = await createRun({
      runId: 'host-sdk-run',
      conversationId: identity.conversationId,
      signal: new AbortController().signal,
      messages: [new HumanMessage('hello')],
      tokenCounter: () => 1,
      user: { id: identity.userId, role: 'ADMIN', tenantId: identity.tenantId } as IUser,
      appConfig: { endpoints: { agents: agentsEndpointSchema.parse(endpoint) } } as AppConfig,
      agents: [
        {
          id: identity.agentId,
          name: 'SDK agent',
          description: '',
          created_at: 0,
          avatar: null,
          provider: Providers.OPENAI,
          model: 'gpt-4.1',
          model_parameters: {
            model: 'gpt-4.1',
            temperature: null,
            maxContextTokens: null,
            max_context_tokens: null,
            max_output_tokens: null,
            top_p: null,
            frequency_penalty: null,
            presence_penalty: null,
          },
          sdk_runtime: binding,
        },
      ],
      customHandlers: {
        [GraphEvents.ON_MESSAGE_DELTA]: {
          handle: async () => {
            deltas.push('delta');
          },
        },
      },
      loadSdkRuntime: () => ({ protocolVersion: 1, createRun: factory }),
    });
    expect(factory).toHaveBeenCalledTimes(1);
    await run.processStream({ messages: [new HumanMessage('hello')] }, { version: 'v2' });
    expect(deltas).toContain('delta');
  });
  it('gates all binding writes and retains explicit removal', () => {
    const patch: { sdk_runtime?: typeof binding | null } = {};
    expect(() => applySdkAgentBindingWrite(patch, binding, undefined, 'ADMIN')).toThrow();
    expect(() => applySdkAgentBindingWrite(patch, binding, endpoint, 'USER')).toThrow();
    expect(patch).toEqual({});
    applySdkAgentBindingWrite(patch, binding, endpoint, 'ADMIN');
    expect(patch.sdk_runtime).toEqual(binding);
    applySdkAgentBindingWrite(patch, undefined, undefined, undefined);
    expect(patch.sdk_runtime).toEqual(binding);
    applySdkAgentBindingWrite(patch, null, undefined, undefined);
    expect(patch.sdk_runtime).toBeNull();
  });
  it('round-trips the binding through management without executable fields', () => {
    const data = agentManagementCreateSchema.parse({
      name: 'Advisor',
      provider: 'openAI',
      model: 'gpt-4.1',
      sdk_runtime: binding,
    });
    expect(
      projectAgentManagementResponse({
        ...data,
        id: identity.agentId,
        version: 1,
        createdAt: '2026-11-13T00:00:00Z',
        updatedAt: '2026-11-13T00:00:00Z',
      }).sdk_runtime,
    ).toEqual(binding);
    expect(
      agentManagementCreateSchema.safeParse({
        provider: 'openAI',
        model: 'gpt-4.1',
        sdk_runtime: { ...binding, module: './untrusted.cjs' },
      }).success,
    ).toBe(false);
  });
  it('leaves native agents on the existing path', () => {
    expect(resolveSdkAgentBinding([{ id: 'native' }], undefined, 'USER')).toBeUndefined();
  });
  it('requires configured runtime and role', () => {
    const agents = [{ id: identity.agentId, sdk_runtime: binding }];
    expect(resolveSdkAgentBinding(agents, endpoint, 'ADMIN')).toEqual({
      binding,
      module: './approved.cjs',
    });
    expect(() => resolveSdkAgentBinding(agents, endpoint, 'USER')).toThrow(
      expect.objectContaining({ code: 'sdk_runtime_forbidden' }),
    );
    expect(() => resolveSdkAgentBinding(agents, undefined, 'ADMIN')).toThrow(
      expect.objectContaining({ code: 'sdk_runtime_unavailable' }),
    );
    expect(() =>
      resolveSdkAgentBinding(
        [{ id: 'saved', sdk_runtime: { ...binding, id: 'constructor' } }],
        endpoint,
        'ADMIN',
      ),
    ).toThrow(expect.objectContaining({ code: 'sdk_runtime_unavailable' }));
  });
  it('does not silently drop native chain members', () => {
    expect(() =>
      resolveSdkAgentBinding(
        [{ id: 'native' }, { id: 'sdk', sdk_runtime: binding }],
        endpoint,
        'ADMIN',
      ),
    ).toThrow(expect.objectContaining({ code: 'sdk_runtime_composition_unsupported' }));
  });
  it('runs a real SDK graph through native event handlers with immutable host identity', async () => {
    const events: string[] = [];
    const cfg = config();
    cfg.customHandlers = {
      [GraphEvents.ON_MESSAGE_DELTA]: {
        handle: async () => {
          events.push('delta');
        },
      },
    };
    const factory = jest.fn(async (input: { config: RunConfig; identity: typeof identity }) => {
      expect(Object.isFrozen(input.identity)).toBe(true);
      const run = await Run.create(input.config);
      if (!run.Graph) throw new Error('Missing graph');
      run.Graph.overrideModel = new FakeChatModel({ responses: ['Shared native events'] });
      return run;
    });
    const uses: string[] = [];
    const usage = createAgentUsage((id, failed) => {
      if (!failed) uses.push(id);
    });
    const run = await createSdkAgentRun({
      ...args(),
      onStart: usage.sdk,
      config: cfg,
      loadModule: () => ({ protocolVersion: 1, createRun: factory }),
    });
    expect(factory.mock.calls[0][0]).toEqual({
      config: cfg,
      identity: { ...identity, runtimeId: binding.id, runId: cfg.runId },
    });
    await run.processStream(
      { messages: [new HumanMessage('hello')] },
      { configurable: { thread_id: identity.conversationId }, version: 'v2' },
    );
    usage.finish(false);
    expect(uses).toEqual([identity.agentId]);
    expect(events).toContain('delta');
    expect(run.getInterrupt()).toBeUndefined();
  });
  it('sanitizes module errors and rejects unsupported versions', async () => {
    await expect(
      createSdkAgentRun({
        ...args(),
        loadModule: () => {
          throw new Error('secret');
        },
      }),
    ).rejects.toMatchObject({
      code: 'sdk_runtime_invalid',
      message: 'The SDK agent runtime is unavailable for this request.',
    });
    await expect(
      createSdkAgentRun({ ...args(), loadModule: () => ({ protocolVersion: 2 }) }),
    ).rejects.toMatchObject({ code: 'sdk_runtime_invalid' });
  });
  it('rejects replacement run identities', async () => {
    await expect(
      createSdkAgentRun({
        ...args(),
        loadModule: () => ({
          protocolVersion: 1,
          createRun: () => Run.create({ ...config(), runId: 'other' }),
        }),
      }),
    ).rejects.toMatchObject({ code: 'sdk_runtime_identity_mismatch' });
  });
  it('does not load modules for aborted requests or missing principals', async () => {
    const controller = new AbortController();
    controller.abort();
    const loadModule = jest.fn();
    await expect(
      createSdkAgentRun({ ...args(), loadModule, signal: controller.signal }),
    ).rejects.toThrow();
    await expect(
      createSdkAgentRun({ ...args(), loadModule, identity: { ...identity, userId: '' } }),
    ).rejects.toMatchObject({ code: 'sdk_runtime_identity_mismatch' });
    expect(loadModule).not.toHaveBeenCalled();
  });
});

it('refuses remote execution when host model protection cannot cross the boundary', () => {
  const remoteBinding = { id: 'private', protocolVersion: 1 as const };
  const remoteEndpoint = {
    sdkRuntimes: {
      private: {
        remote: {
          url: 'wss://worker/sdk',
          secret: '${SDK_RUNTIME_SECRET}',
          connectTimeoutMs: 10000,
          rpcTimeoutMs: 60000,
          maxFrameBytes: 1048576,
          maxBufferedBytes: 4194304,
          maxRunMs: 600000,
        },
        roles: ['ADMIN'],
      },
    },
  };
  expect(() =>
    resolveSdkAgentBinding(
      [{ id: 'saved', sdk_runtime: remoteBinding }],
      remoteEndpoint,
      'ADMIN',
      true,
    ),
  ).toThrow(expect.objectContaining({ code: 'sdk_runtime_policy_unsupported' }));
  expect(
    resolveSdkAgentBinding(
      [{ id: 'saved', sdk_runtime: remoteBinding }],
      remoteEndpoint,
      'ADMIN',
      false,
    ),
  ).toMatchObject({ binding: remoteBinding, remote: remoteEndpoint.sdkRuntimes.private.remote });
});

test('refuses native file-enabled runtimes in callers without a file host', async () => {
  await expect(
    createSdkAgentRun({
      config: config(),
      identity,
      registration: {
        binding,
        remote: {
          url: 'ws://127.0.0.1:8804/sdk',
          secret: 'file-test-secret-at-least-32-characters',
          hostFiles: true,
        },
      },
    }),
  ).rejects.toMatchObject({ code: 'sdk_runtime_unavailable' });
});

describe('whether the configured model answers', () => {
  const roles = ['ADMIN'];
  const remote = {
    url: 'wss://worker/sdk',
    secret: 'secret',
    connectTimeoutMs: 10000,
    rpcTimeoutMs: 60000,
    maxFrameBytes: 1048576,
    maxBufferedBytes: 4194304,
    maxRunMs: 600000,
  };
  const endpoint: Parameters<typeof answersWithConfiguredModel>[1] = {
    sdkRuntimes: {
      module: { module: './approved.cjs', roles },
      own: { remote, roles },
      ours: { remote: { ...remote, hostModel: true }, roles },
      partner: { a2a: a2aRuntimeSchema.parse({ card: 'https://partner.example/card' }), roles },
    },
  };

  it.each([
    ['module', true],
    ['own', false],
    ['ours', true],
    ['partner', false],
    ['removed', false],
    ['constructor', false],
  ])('for the runtime %s: %s', (id, expected) => {
    const sdk_runtime = { id, protocolVersion: 1 as const };
    expect(answersWithConfiguredModel({ sdk_runtime }, endpoint)).toBe(expected);
  });

  it('for an agent without a runtime', () => {
    expect(answersWithConfiguredModel({}, endpoint)).toBe(true);
  });
});
