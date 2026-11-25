import { WebSocketServer } from 'ws';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { ensureHandler } from '@langchain/core/callbacks/manager';
import { FakeChatModel as TestModel } from '@langchain/core/utils/testing';
import { HumanMessage, AIMessageChunk } from '@librechat/agents/langchain/messages';
import { createRemoteSdkRun, createRemoteSdkServer } from '@librechat/agents/runtime';
import {
  agentsEndpointSchema,
  FileSources,
  getProductTrackingConfig,
} from 'librechat-data-provider';
import {
  createHostProviderTextService,
  createHostModelService,
  HostModelAdmission,
  ProviderTextAdmission,
  Run,
  Providers,
  GraphEvents,
  FakeChatModel,
} from '@librechat/agents';
import type { RemoteSdkFactoryInput, RemoteSdkServerOptions } from '@librechat/agents/runtime';
import type { IUser } from '@librechat/data-schemas';
import type { RunConfig } from '@librechat/agents';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import type { InitialModelBoundAdmissionCallback } from '../../middleware/modelBoundContent';
import {
  createPrivateTextInitialAdmissionCallback,
  getPrivateTextModelHooks,
  withPrivateTextAdmissionConfig,
} from '../../protection/private/admission';
import {
  createPrivateTextIngress,
  stampPrivateTextMessage,
  getPrivateTextInspectionTokens,
} from '../../protection/private/submission';
import {
  createInitialModelBoundAdmissionCallback,
  createModelBoundChatModelCallback,
} from '../../middleware/modelBoundContent';
import { createSdkAgentRun, resolveSdkAgentBinding } from '../sdk';
import { createHostModelLifecycle } from './admission';
import { createRun as createHostRun } from '../run';
import { createSdkModelHost } from './builder';

const secret = 'sdk-runtime-test-secret-at-least-32-characters';
const identity = {
  runtimeId: 'custom',
  agentId: 'agent_saved',
  userId: 'user',
  tenantId: 'tenant',
  conversationId: 'conversation',
  runId: 'response',
};
function hostConfig(): RunConfig {
  return {
    runId: identity.runId,
    tokenCounter: () => 1,
    returnContent: true,
    graphConfig: {
      type: 'standard',
      llmConfig: { provider: Providers.OPENAI },
      agents: [
        {
          agentId: identity.agentId,
          provider: Providers.OPENAI,
          clientOptions: { model: 'gpt-4.1' },
          tools: [],
        },
      ],
    },
  };
}
const invocation = () => ({
  version: 'v2' as const,
  configurable: { thread_id: identity.conversationId },
});
async function factory(input: RemoteSdkFactoryInput) {
  const run = await Run.create({
    ...input.config,
    returnContent: true,
    tokenCounter: () => 1,
    graphConfig: {
      type: 'standard',
      compileOptions: input.compileOptions,
      llmConfig: { provider: Providers.OPENAI },
      agents: [
        {
          agentId: input.identity.agentId,
          provider: Providers.OPENAI,
          clientOptions: { model: 'gpt-4.1' },
          tools: [],
        },
      ],
    },
  });
  if (!run.Graph) throw new Error('Missing graph');
  run.Graph.overrideModel = new FakeChatModel({
    responses: ['A separately hosted SDK reply'],
    sleep: 1,
  });
  return run;
}
async function fixture(createRun = factory, overrides: Partial<RemoteSdkServerOptions> = {}) {
  const runtime = createRemoteSdkServer({
    runtimeId: identity.runtimeId,
    secret,
    authorize: (principal) => principal.agentId === identity.agentId,
    createRun,
    ...overrides,
  });
  await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(runtime.server.address() as AddressInfo).port}/sdk`;
  return { ...runtime, remote: { url, secret } };
}

describe('remote host provider-text protection', () => {
  const binding = () =>
    createHostProviderTextService({
      identity,
      admission: new ProviderTextAdmission({
        maxConcurrentInspections: 2,
        maxBufferedBytes: 16384,
      }),
      inspectionTimeoutMs: 1000,
      policy: {
        version: 1,
        timeoutMs: 10000,
        maxAttemptBytes: 8192,
        maxBufferedBytes: 16384,
        classify: () => 'prose',
        inspect: ({ content }) => ({
          version: 1,
          ok: true,
          value: {
            content: content.replaceAll('PRIVATE', '[redacted]'),
            replacements: 1,
            categories: [],
          },
        }),
      },
    });
  it('releases only host-approved output through real remote SDK handlers and final persistence', async () => {
    const runtime = await fixture(async (input) => {
      const run = await factory(input);
      run.Graph!.overrideModel = new FakeChatModel({ responses: ['PRIVATE prose'], sleep: 1 });
      return run;
    });
    const visible: string[] = [];
    try {
      const run = await createRemoteSdkRun({
        config: {
          ...hostConfig(),
          customHandlers: {
            [GraphEvents.ON_MESSAGE_DELTA]: {
              handle: async (_event, data) => {
                visible.push(JSON.stringify(data));
              },
            },
          },
        },
        identity,
        remote: runtime.remote,
        hostServices: { providerText: binding() },
      });
      const content = await run.processStream({ messages: [new HumanMessage('go')] }, invocation());
      expect(JSON.stringify(content)).toContain('[redacted]');
      expect(JSON.stringify(content)).not.toContain('PRIVATE');
      expect(visible.join('')).toContain('[redacted]');
      expect(visible.join('')).not.toContain('PRIVATE');
      expect(JSON.stringify(run.getRunMessages())).not.toContain('PRIVATE');
    } finally {
      await runtime.close();
    }
  });
  it('fails before model execution when a trusted factory omits the supplied protection', async () => {
    const runtime = await fixture((input) =>
      factory({ ...input, config: { ...input.config, providerTextProtection: undefined } }),
    );
    try {
      const run = await createRemoteSdkRun({
        config: hostConfig(),
        identity,
        remote: runtime.remote,
        hostServices: { providerText: binding() },
      });
      await expect(
        run.processStream({ messages: [new HumanMessage('go')] }, invocation()),
      ).rejects.toThrow('SDK runtime execution failed');
      expect(run.getRunMessages()).toEqual([]);
    } finally {
      await runtime.close();
    }
  });
});

it.each([
  'providerText',
  'model',
  'builderModel',
  'modelAdmission',
  'modelAdmissionWithProviderText',
] as const)(
  'rejects a worker without %s capability before factory admission',
  async (capability) => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const methods: string[] = [];
    const capabilities = {
      transportVersion: 2,
      hostTools: 2,
      ...(capability === 'modelAdmissionWithProviderText'
        ? { providerText: 1, modelAdmission: 1, hostModel: 1, builderModel: 1 }
        : {}),
      ...(['builderModel', 'modelAdmission'].includes(capability)
        ? { hostModel: 1, ...(capability === 'modelAdmission' ? { builderModel: 1 } : {}) }
        : {}),
    };
    server.on('connection', (socket) =>
      socket.on('message', (data) => {
        const { id, method } = JSON.parse(data.toString());
        methods.push(method);
        socket.send(JSON.stringify({ type: 'result', id, data: capabilities }));
      }),
    );
    const providerText = createHostProviderTextService({
      identity,
      policy: {
        version: 1,
        timeoutMs: 1000,
        maxAttemptBytes: 4096,
        maxBufferedBytes: 8192,
        classify: () => 'prose',
        inspect: () => ({ version: 1, ok: false, error: { code: 'blocked' } }),
      },
    });
    try {
      const run = await createRemoteSdkRun({
        config: hostConfig(),
        identity,
        remote: { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, secret },
        hostServices:
          capability === 'providerText'
            ? { providerText }
            : {
                model: nativeModelBinding(),
                ...(capability === 'modelAdmissionWithProviderText' ? { providerText } : {}),
                ...(['modelAdmission', 'modelAdmissionWithProviderText'].includes(capability)
                  ? { modelLifecycle: createHostModelLifecycle(identity.agentId, 16) }
                  : {}),
                ...(capability === 'builderModel'
                  ? {
                      modelProfile: {
                        provider: Providers.OPENAI,
                        name: 'host-native',
                        streaming: true,
                      },
                    }
                  : {}),
              },
      });
      await expect(
        run.processStream(
          { messages: [] },
          {
            ...invocation(),
            callbacks: [
              admissionCallback(
                createInitialModelBoundAdmissionCallback({
                  agentIds: [identity.agentId],
                  isActive: () => true,
                  onAllowed: () => {},
                }),
              ),
            ],
          },
        ),
      ).rejects.toThrow('SDK runtime execution failed');
      expect(methods).toEqual(['capabilities']);
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

function nativeModelBinding() {
  const model = new TestModel({});
  model._streamResponseChunks = async function* () {
    for (const text of ['host ', 'model ', 'reply'])
      yield new ChatGenerationChunk({ text, message: new AIMessageChunk({ content: text }) });
  };
  return createHostModelService({
    identity,
    model,
    descriptor: {
      version: 1,
      reference: 'primary',
      provider: Providers.OPENAI,
      model: 'host-native',
      streaming: true,
      tools: [],
    },
    admission: new HostModelAdmission({ maxConcurrentCalls: 2, maxRequestBytes: 65536 }),
    limits: { timeoutMs: 3000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
  });
}
it('runs the host-native model through worker graph events and terminal persistence', async () => {
  const runtime = await fixture(async (input) => {
    const run = await factory(input);
    run.Graph!.overrideModel = input.hostModel;
    return run;
  });
  try {
    const deltas: unknown[] = [];
    const config = hostConfig();
    config.customHandlers = {
      [GraphEvents.ON_MESSAGE_DELTA]: {
        handle: async (_event, data) => {
          deltas.push(data);
        },
      },
    };
    const run = await createRemoteSdkRun({
      config,
      identity,
      remote: runtime.remote,
      hostServices: { model: nativeModelBinding() },
    });
    const content = await run.processStream({ messages: [new HumanMessage('go')] }, invocation());
    expect(JSON.stringify(content)).toContain('host model reply');
    expect(deltas.length).toBeGreaterThan(1);
    expect(JSON.stringify(run.getRunMessages())).toContain('host model reply');
  } finally {
    await runtime.close();
  }
});
it('refuses a worker factory that drops the required host model', async () => {
  const runtime = await fixture();
  try {
    const run = await createRemoteSdkRun({
      config: hostConfig(),
      identity,
      remote: runtime.remote,
      hostServices: { model: nativeModelBinding() },
    });
    await expect(
      run.processStream({ messages: [new HumanMessage('go')] }, invocation()),
    ).rejects.toThrow('execution failed');
  } finally {
    await runtime.close();
  }
});

describe('saved-agent builder host model', () => {
  it.each([false, true])(
    'records one usage fact per remote model call with hostModel=%s',
    async (hostModel) => {
      const native = new TestModel({});
      native._streamResponseChunks = async function* () {
        yield new ChatGenerationChunk({
          text: 'tracked reply',
          message: new AIMessageChunk({
            content: 'tracked reply',
            usage_metadata: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
          }),
        });
      };
      const runtime = await fixture(async (input) => {
        const run = await factory(input);
        run.Graph!.overrideModel = hostModel ? input.hostModel : native;
        return run;
      });
      try {
        const endpoint = agentsEndpointSchema.parse({
          sdkHostModels: {},
          sdkRuntimes: {
            custom: { remote: { ...runtime.remote, hostModel }, roles: ['ADMIN'] },
          },
        });
        const productTracker = jest.fn();
        const modelEnd = jest.fn();
        const run = await createHostRun({
          runId: identity.runId,
          conversationId: identity.conversationId,
          signal: new AbortController().signal,
          tokenCounter: () => 1,
          user: { id: identity.userId, role: 'ADMIN', tenantId: identity.tenantId } as IUser,
          appConfig: {
            config: {},
            fileStrategy: FileSources.local,
            imageOutputType: 'png',
            endpoints: { agents: endpoint },
          },
          productTrackingRequest: {
            productTracking: getProductTrackingConfig({ productTracking: { enabled: true } }),
            productTracker,
          },
          sdkModelHost: createSdkModelHost(endpoint.sdkHostModels, ({ clientOptions }) => {
            Object.assign(native, {
              callbacks:
                clientOptions != null &&
                typeof clientOptions === 'object' &&
                'callbacks' in clientOptions
                  ? clientOptions.callbacks
                  : undefined,
            });
            return native;
          }),
          agents: [
            {
              id: identity.agentId,
              name: 'Tracked remote agent',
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
              sdk_runtime: { id: 'custom', protocolVersion: 1 },
            },
          ],
          customHandlers: { [GraphEvents.CHAT_MODEL_END]: { handle: modelEnd } },
        });
        await run.processStream({ messages: [new HumanMessage('hello')] }, invocation());
        expect(modelEnd).toHaveBeenCalledTimes(1);
        const facts = productTracker.mock.calls.map(([fact]) => fact);
        expect(facts.filter((fact) => fact.name === 'librechat.chat.model.usage.recorded')).toEqual(
          [
            expect.objectContaining({
              runId: identity.runId,
              conversationId: identity.conversationId,
              agentId: identity.agentId,
              model: 'gpt-4.1',
              outcome: 'completed',
              input_tokens: 3,
              output_tokens: 2,
              total_tokens: 5,
            }),
          ],
        );
        expect(facts.filter((fact) => fact.name === 'librechat.chat.agent.invoked')).toHaveLength(
          1,
        );
      } finally {
        await runtime.close();
      }
    },
  );

  it('uses the resolved saved-agent configuration through the production createRun path', async () => {
    const runtime = await fixture(async (input) => {
      const run = await factory(input);
      run.Graph!.overrideModel = input.hostModel;
      const context = run.Graph!.agentContexts.get(identity.agentId)!;
      context.provider = input.agent.model!.provider;
      context.clientOptions = {
        model: input.agent.model!.name,
        streaming: input.agent.model!.streaming,
      };
      return run;
    });
    try {
      const endpoint = agentsEndpointSchema.parse({
        sdkHostModels: {},
        sdkRuntimes: {
          custom: { remote: { ...runtime.remote, hostModel: true }, roles: ['ADMIN'] },
        },
      });
      const native = new TestModel({});
      native._streamResponseChunks = async function* () {
        yield new ChatGenerationChunk({
          text: 'builder reply',
          message: new AIMessageChunk({ content: 'builder reply' }),
        });
      };
      const filters = {
        messages: {
          pii: {
            fields: ['text' as const],
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'Private', regex: 'PRIVATE-CALLBACK' }],
          },
        },
      };
      const policy = createModelBoundChatModelCallback({ filters });
      Object.assign(native, { callbacks: [policy] });
      const persisted = jest.fn();
      const initial = createInitialModelBoundAdmissionCallback({
        agentIds: [identity.agentId],
        isActive: () => true,
        onAllowed: persisted,
      });
      const initialize = jest.fn(() => native);
      const delta = jest.fn();
      const run = await createHostRun({
        runId: identity.runId,
        conversationId: identity.conversationId,
        signal: new AbortController().signal,
        tokenCounter: () => 1,
        user: { id: identity.userId, role: 'ADMIN', tenantId: identity.tenantId } as IUser,
        appConfig: {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          filters,
          endpoints: { agents: endpoint },
        },
        modelCallbacks: [policy],
        sdkModelHost: createSdkModelHost(endpoint.sdkHostModels, initialize),
        agents: [
          {
            id: identity.agentId,
            name: 'Builder agent',
            description: '',
            created_at: 0,
            avatar: null,
            provider: Providers.OPENAI,
            model: 'gpt-4.1',
            model_parameters: {
              model: 'gpt-4.1',
              temperature: 0.25,
              maxContextTokens: null,
              max_context_tokens: null,
              max_output_tokens: null,
              top_p: null,
              frequency_penalty: null,
              presence_penalty: null,
            },
            sdk_runtime: { id: 'custom', protocolVersion: 1 },
          },
        ],
        customHandlers: { [GraphEvents.ON_MESSAGE_DELTA]: { handle: delta } },
      });
      await run.processStream(
        { messages: [new HumanMessage('hello')] },
        { ...invocation(), callbacks: [admissionCallback(initial)] },
      );
      expect(persisted).toHaveBeenCalledTimes(1);
      expect(initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: Providers.OPENAI,
          clientOptions: expect.objectContaining({ model: 'gpt-4.1', temperature: 0.25 }),
        }),
      );
      expect(delta).toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });
  it.each([false, true])(
    'streams the saved model with a matching worker profile (mismatch=%s)',
    async (mismatch) => {
      let received: RemoteSdkFactoryInput | undefined;
      const runtime = await fixture(async (input) => {
        received = input;
        const run = await factory(input);
        run.Graph!.overrideModel = input.hostModel;
        const context = run.Graph!.agentContexts.get(identity.agentId)!;
        context.provider = input.agent.model!.provider;
        context.clientOptions = {
          model: mismatch ? 'worker-model' : input.agent.model!.name,
          streaming: input.agent.model!.streaming,
        };
        return run;
      });
      try {
        const endpoint = agentsEndpointSchema.parse({
          sdkHostModels: {},
          sdkRuntimes: {
            custom: { remote: { ...runtime.remote, hostModel: true }, roles: ['ADMIN'] },
          },
        });
        const registration = resolveSdkAgentBinding(
          [{ id: identity.agentId, sdk_runtime: { id: 'custom', protocolVersion: 1 } }],
          endpoint,
          'ADMIN',
        )!;
        const native = new TestModel({});
        native._streamResponseChunks = async function* () {
          yield new ChatGenerationChunk({
            text: 'host reply',
            message: new AIMessageChunk({ content: 'host reply' }),
          });
        };
        const generate = jest.spyOn(native, '_streamResponseChunks');
        const modelHost = createSdkModelHost(endpoint.sdkHostModels, () => native);
        const cfg = hostConfig();
        if (!('agents' in cfg.graphConfig)) throw new Error('Missing agent config');
        cfg.graphConfig.agents[0].clientOptions = {
          model: 'saved-builder-model',
          apiKey: 'secret-never-sent',
          temperature: 0.2,
        };
        const run = await createSdkAgentRun({ config: cfg, identity, registration, modelHost });
        const promise = run.processStream({ messages: [new HumanMessage('hello')] }, invocation());
        if (mismatch) {
          await expect(promise).rejects.toThrow('SDK runtime execution failed');
          expect(generate).not.toHaveBeenCalled();
        } else {
          await expect(promise).resolves.toBeDefined();
          expect(generate).toHaveBeenCalled();
          expect(run.getRunMessages()?.length).toBeGreaterThan(0);
        }
        expect(received!.agent.model).toEqual({
          provider: Providers.OPENAI,
          name: 'saved-builder-model',
          streaming: true,
        });
        expect(JSON.stringify(received!.agent)).not.toContain('secret-never-sent');
      } finally {
        await runtime.close();
      }
    },
  );

  it('keeps protected saved-agent deployments gated even with host execution enabled', () => {
    const endpoint = agentsEndpointSchema.parse({
      sdkRuntimes: {
        custom: {
          remote: { url: 'ws://localhost:9999', secret, hostModel: true },
          roles: ['ADMIN'],
        },
      },
    });
    expect(() =>
      resolveSdkAgentBinding(
        [{ id: identity.agentId, sdk_runtime: { id: 'custom', protocolVersion: 1 } }],
        endpoint,
        'ADMIN',
        true,
      ),
    ).toThrow(expect.objectContaining({ code: 'sdk_runtime_policy_unsupported' }));
  });

  it('requires the shared host owner instead of falling back to a worker-owned model', async () => {
    await expect(
      createSdkAgentRun({
        config: hostConfig(),
        identity,
        registration: {
          binding: { id: 'custom', protocolVersion: 1 },
          remote: { url: 'ws://localhost:9999', secret, hostModel: true },
        },
      }),
    ).rejects.toMatchObject({ code: 'sdk_runtime_unavailable' });
  });
});

function admissionCallback(initial: InitialModelBoundAdmissionCallback) {
  // The host callback inspects lineage only. LangChain's native-message type is wider than its policy projection.
  return ensureHandler({
    ...initial,
    handleChatModelStart: (_model, _messages, runId, parent, extra, tags, metadata) =>
      initial.handleChatModelStart(undefined, [], runId, parent, extra, tags, metadata),
  });
}

describe('remote native policy admission', () => {
  it.each(['allowed', 'input-blocked', 'output-blocked'] as const)(
    'negotiates combined policy and admits only approved output (%s)',
    async (outcome) => {
      const persisted = jest.fn();
      const nativeCall = jest.fn();
      const visible: string[] = [];
      const inspect = jest.fn(() => {
        expect(persisted).not.toHaveBeenCalled();
        return outcome === 'output-blocked'
          ? { version: 1 as const, ok: false as const, error: { code: 'blocked' as const } }
          : {
              version: 1 as const,
              ok: true as const,
              value: { content: 'approved', replacements: 1, categories: [] },
            };
      });
      const createRun = jest.fn(async (input: RemoteSdkFactoryInput) => {
        const run = await factory(input);
        run.Graph!.overrideModel = input.hostModel;
        return run;
      });
      const runtime = await fixture(createRun);
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const native = new TestModel({});
        Object.assign(native, {
          callbacks: [
            createModelBoundChatModelCallback({
              filters: {
                messages: {
                  pii: {
                    fields: ['text'],
                    starterPatterns: [],
                    customPatterns: [{ id: 'private', label: 'Private', regex: 'PRIVATE-INPUT' }],
                  },
                },
              },
            }),
          ],
        });
        native._streamResponseChunks = async function* () {
          nativeCall();
          yield new ChatGenerationChunk({
            text: 'PRIVATE-OUTPUT',
            message: new AIMessageChunk('PRIVATE-OUTPUT'),
          });
        };
        const config = hostConfig();
        config.customHandlers = {
          [GraphEvents.ON_MESSAGE_DELTA]: {
            handle: async (_event, data) => {
              visible.push(JSON.stringify(data));
            },
          },
        };
        const host = createSdkModelHost(
          agentsEndpointSchema.parse({ sdkHostModels: {} }).sdkHostModels,
          () => native,
        )!;
        const initial = createInitialModelBoundAdmissionCallback({
          agentIds: [identity.agentId],
          isActive: () => true,
          onAllowed: persisted,
        });
        const run = await createRemoteSdkRun({
          config,
          identity,
          remote: runtime.remote,
          hostServices: {
            ...host.bind(config, identity),
            providerText: createHostProviderTextService({
              identity,
              policy: {
                version: 1,
                timeoutMs: 1000,
                maxAttemptBytes: 4096,
                maxBufferedBytes: 8192,
                classify: () => 'prose',
                inspect,
              },
            }),
          },
        });
        const result = run.processStream(
          { messages: [new HumanMessage(outcome === 'input-blocked' ? 'PRIVATE-INPUT' : 'hello')] },
          { ...invocation(), callbacks: [admissionCallback(initial)] },
        );
        if (outcome === 'allowed') {
          const content = await result;
          expect(JSON.stringify(content)).toContain('approved');
          expect(persisted).toHaveBeenCalledTimes(1);
          expect(nativeCall).toHaveBeenCalledTimes(1);
          expect(inspect).toHaveBeenCalledTimes(1);
          expect(visible.join('')).toContain('approved');
          expect(JSON.stringify(run.getRunMessages())).not.toContain('PRIVATE-OUTPUT');
        } else {
          await expect(result).rejects.toThrow();
          expect(persisted).not.toHaveBeenCalled();
          expect(nativeCall).toHaveBeenCalledTimes(outcome === 'input-blocked' ? 0 : 1);
          expect(inspect).toHaveBeenCalledTimes(outcome === 'input-blocked' ? 0 : 1);
        }
        expect(visible.join('')).not.toContain('PRIVATE-OUTPUT');
      } finally {
        log.mockRestore();
        await runtime.close();
      }
    },
  );
  it.each([false, true])(
    'does not persist cancelled partial output (combined=%s)',
    async (combined) => {
      const persisted = jest.fn();
      const initial = createInitialModelBoundAdmissionCallback({
        agentIds: [identity.agentId],
        isActive: () => true,
        onAllowed: persisted,
      });
      const abort = new AbortController();
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runtime = await fixture(async (input) => {
        const run = await factory(input);
        run.Graph!.overrideModel = input.hostModel;
        return run;
      });
      try {
        const model = new TestModel({});
        model._streamResponseChunks = async function* () {
          yield new ChatGenerationChunk({
            text: 'partial',
            message: new AIMessageChunk({ content: 'partial' }),
          });
          entered();
          await pending;
        };
        const config = hostConfig();
        const modelHost = createSdkModelHost(
          agentsEndpointSchema.parse({ sdkHostModels: {} }).sdkHostModels,
          () => model,
        )!;
        const inspect = jest.fn(() => ({
          version: 1 as const,
          ok: true as const,
          value: { content: 'approved', replacements: 0, categories: [] },
        }));
        const run = await createRemoteSdkRun({
          config,
          identity,
          remote: runtime.remote,
          hostServices: {
            ...modelHost.bind(config, identity, abort.signal),
            ...(combined && {
              providerText: createHostProviderTextService({
                identity,
                policy: {
                  version: 1,
                  timeoutMs: 1000,
                  maxAttemptBytes: 4096,
                  maxBufferedBytes: 8192,
                  classify: () => 'prose',
                  inspect,
                },
              }),
            }),
          },
        });
        const execution = run.processStream(
          { messages: [new HumanMessage('safe')] },
          { ...invocation(), signal: abort.signal, callbacks: [admissionCallback(initial)] },
        );
        void execution.catch(() => {});
        await started;
        abort.abort();
        release();
        await expect(execution).rejects.toThrow('cancelled');
        expect(inspect).not.toHaveBeenCalled();
        expect(persisted).not.toHaveBeenCalled();
      } finally {
        release();
        await runtime.close();
      }
    },
  );
  it.each([false, true])(
    'admits deferred persistence only after the safe model node (blocked=%s)',
    async (blocked) => {
      const persisted = jest.fn();
      const nativeCall = jest.fn();
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      const callback = createModelBoundChatModelCallback({
        filters: {
          messages: {
            pii: {
              fields: ['text'],
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-CALLBACK' }],
            },
          },
        },
      });
      const initial = createInitialModelBoundAdmissionCallback({
        agentIds: [identity.agentId],
        isActive: () => true,
        onAllowed: persisted,
      });
      const runtime = await fixture(async (input) => {
        const run = await factory(input);
        run.Graph!.overrideModel = input.hostModel;
        return run;
      });
      try {
        const model = new TestModel({});
        Object.assign(model, { callbacks: [callback] });
        model._streamResponseChunks = async function* () {
          nativeCall();
          expect(persisted).not.toHaveBeenCalled();
          yield new ChatGenerationChunk({
            text: 'safe reply',
            message: new AIMessageChunk({ content: 'safe reply' }),
          });
        };
        const endpoint = agentsEndpointSchema.parse({ sdkHostModels: {} });
        const run = await createSdkAgentRun({
          config: hostConfig(),
          identity,
          registration: {
            binding: { id: 'custom', protocolVersion: 1 },
            remote: { ...runtime.remote, hostModel: true },
          },
          modelHost: createSdkModelHost(endpoint.sdkHostModels, () => model),
        });
        const promise = run.processStream(
          { messages: [new HumanMessage(blocked ? 'PRIVATE-CALLBACK' : 'safe input')] },
          { ...invocation(), callbacks: [admissionCallback(initial)] },
        );
        if (blocked) {
          await expect(promise).rejects.toMatchObject({ code: 'content_filter_block' });
          expect(nativeCall).not.toHaveBeenCalled();
          expect(persisted).not.toHaveBeenCalled();
        } else {
          await expect(promise).resolves.toBeDefined();
          expect(nativeCall).toHaveBeenCalledTimes(1);
          expect(persisted).toHaveBeenCalledTimes(1);
        }
      } finally {
        log.mockRestore();
        await runtime.close();
      }
    },
  );

  it.each([false, true])(
    'commits captured private text before provider execution (persistence failure=%s)',
    async (failPersistence) => {
      const filters = {
        messages: {
          pii: {
            action: 'redact' as const,
            fields: ['text' as const],
            starterPatterns: [],
            customPatterns: [
              {
                id: 'email',
                label: 'Email',
                regex: 'alice@example\\.com',
                category: 'email' as const,
              },
            ],
          },
        },
      };
      const req = {
        path: '/',
        user: { id: identity.userId },
        body: { text: 'alice@example.com', clientRequestId: 'private-remote' },
      } as unknown as Request;
      createPrivateTextIngress({
        getFilters: () => filters,
        getLegacyPii: () => undefined,
        getKey: () => 'ab'.repeat(32),
      })(req, {} as never, jest.fn());
      const message = stampPrivateTextMessage(req, {
        messageId: 'user',
        conversationId: identity.conversationId,
        text: req.body.text,
        isCreatedByUser: true,
      });
      const persisted = jest.fn(async () => {
        if (failPersistence) throw new Error('persistence unavailable');
        return { message };
      });
      const cancelled = jest.fn();
      const created = jest.fn();
      const nativeCall = jest.fn();
      const initial = createPrivateTextInitialAdmissionCallback(req, {
        agentIds: [identity.agentId],
        start: persisted,
        cancel: cancelled,
        onPersisted: created,
      })!;
      const callback = createModelBoundChatModelCallback(
        {
          filters,
          storedMessages: [message],
          privateTextTokens: getPrivateTextInspectionTokens([message]),
        },
        getPrivateTextModelHooks(req, initial, persisted, cancelled, created),
      );
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      const runtime = await fixture(async (input) => {
        const run = await factory(input);
        run.Graph!.overrideModel = input.hostModel;
        return run;
      });
      try {
        const model = new TestModel({});
        Object.assign(model, { callbacks: [callback] });
        model._streamResponseChunks = async function* () {
          expect(created).toHaveBeenCalledTimes(1);
          nativeCall();
          yield new ChatGenerationChunk({
            text: 'safe reply',
            message: new AIMessageChunk({ content: 'safe reply' }),
          });
        };
        const run = await createSdkAgentRun({
          config: hostConfig(),
          identity,
          registration: {
            binding: { id: 'custom', protocolVersion: 1 },
            remote: { ...runtime.remote, hostModel: true },
          },
          modelHost: createSdkModelHost(
            agentsEndpointSchema.parse({ sdkHostModels: {} }).sdkHostModels,
            () => model,
          ),
        });
        const promise = run.processStream(
          { messages: [new HumanMessage(req.body.text)] },
          {
            ...withPrivateTextAdmissionConfig(invocation(), initial),
            callbacks: [admissionCallback(initial)],
          },
        );
        if (failPersistence) {
          await expect(promise).rejects.toThrow('SDK runtime execution failed');
          expect(nativeCall).not.toHaveBeenCalled();
          expect(cancelled).toHaveBeenCalled();
        } else {
          await expect(promise).resolves.toBeDefined();
          expect(nativeCall).toHaveBeenCalledTimes(1);
        }
        expect(persisted).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
        await runtime.close();
      }
    },
  );
});
