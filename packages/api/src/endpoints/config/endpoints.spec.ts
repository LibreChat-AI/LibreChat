import { Types } from 'mongoose';
import {
  AuthType,
  AgentCapabilities,
  EModelEndpoint,
  PrincipalType,
  agentsEndpointSchema,
  exhibitsConfigSchema,
  defaultAgentCapabilities,
} from 'librechat-data-provider';
import type { AppConfig, IConfig } from '@librechat/data-schemas';
import type { AppConfigServiceDeps } from '~/app/service';
import type { EndpointsConfigDeps } from './endpoints';
import type { ServerRequest } from '~/types';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { createEndpointsConfigService } from './endpoints';
import { createAppConfigService } from '~/app/service';

function appConfig(partial: Record<string, unknown>): AppConfig {
  return partial as unknown as AppConfig;
}

function configDoc(partial: Record<string, unknown>): IConfig {
  return partial as unknown as IConfig;
}

function createAppConfigCache() {
  const store = new Map<string, unknown>();
  return {
    get: jest.fn((key: string) => Promise.resolve(store.get(key))),
    set: jest.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve(undefined);
    }),
    delete: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve(true);
    }),
  };
}

type ConfigPrincipals = NonNullable<Parameters<AppConfigServiceDeps['getApplicableConfigs']>[0]>;

function createMockDeps(overrides: Partial<EndpointsConfigDeps> = {}): EndpointsConfigDeps {
  return {
    getAppConfig: jest.fn().mockResolvedValue(appConfig({ endpoints: {} })),
    loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
      [EModelEndpoint.openAI]: { userProvide: false, order: 0 },
    }),
    loadCustomEndpointsConfig: jest.fn().mockReturnValue(undefined),
    ...overrides,
  };
}

type TestRequestOverrides = {
  body?: Partial<ServerRequest['body']>;
  config?: AppConfig;
  user?: { id?: string; role?: string; tenantId?: string };
};

function fakeReq(overrides: TestRequestOverrides = {}): ServerRequest {
  return { user: { id: 'u1', role: 'USER' }, ...overrides } as ServerRequest;
}

describe('createEndpointsConfigService', () => {
  it('keeps scoped results identical to the catalog and reuses request config', async () => {
    const enabled = process.env.ENDPOINTS;
    process.env.ENDPOINTS = 'openAI,google,agents,azureOpenAI,custom';
    try {
      const defaults = { google: { userProvide: true }, openAI: { userProvide: false } };
      const deps = createMockDeps({
        loadCustomEndpointsConfig: undefined,
        loadDefaultEndpointsConfig: async (_config, selected) =>
          Object.fromEntries(
            Object.entries(defaults).filter(([key]) => !selected || key === selected),
          ),
      });
      const req = fakeReq({
        config: appConfig({
          endpoints: {
            azureOpenAI: {
              groupMap: { first: { models: { sample: { reasoningEfforts: ['low'] } } } },
            },
            anthropic: { vertexConfig: { enabled: true } },
            custom: [
              {
                name: 'Ollama',
                apiKey: 'user_provided',
                baseURL: 'https://example.test',
                models: { default: ['sample'] },
              },
              {
                name: 'ollama',
                apiKey: 'placeholder',
                baseURL: 'user_provided',
                models: { default: ['sample'] },
                customParams: { defaultParamsEndpoint: 'google' },
              },
              { name: 'Ollama' },
              {
                name: 'vertexai',
                apiKey: 'user_provided',
                baseURL: 'https://example.test',
                models: { fetch: true },
                customParams: { defaultParamsEndpoint: 'google' },
              },
            ],
          },
        }),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const catalog = (await getEndpointsConfig(req)) ?? {};
      for (const key of [
        'openAI',
        'google',
        'vertexai',
        'ollama',
        'Ollama',
        'azureOpenAI',
        'anthropic',
        'missing',
      ]) {
        expect(await getEndpointsConfig(req, key)).toEqual(
          catalog[key] ? { [key]: catalog[key] } : {},
        );
      }
      expect(catalog.ollama).toMatchObject({
        userProvide: true,
        userProvideURL: true,
        customParams: { defaultParamsEndpoint: 'google' },
      });
      expect(catalog.azureOpenAI?.modelReasoningEfforts).toEqual({ sample: ['low'] });
      expect(deps.getAppConfig).not.toHaveBeenCalled();
    } finally {
      if (enabled == null) delete process.env.ENDPOINTS;
      else process.env.ENDPOINTS = enabled;
    }
  });

  describe('getEndpointsConfig', () => {
    it('merges default and custom endpoints', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.openAI]: { userProvide: false, order: 0 },
        }),
        loadCustomEndpointsConfig: jest.fn().mockReturnValue({
          myCustom: { userProvide: true },
        }),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.openAI]).toBeDefined();
      expect(result?.myCustom).toBeDefined();
    });

    it('adds azureOpenAI when configured', async () => {
      const deps = createMockDeps({
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: { [EModelEndpoint.azureOpenAI]: { modelNames: ['gpt-4'] } },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.azureOpenAI]).toEqual(
        expect.objectContaining({ userProvide: false }),
      );
    });

    it('serves only the declared Azure efforts, not the deployment details', async () => {
      const deps = createMockDeps({
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.azureOpenAI]: {
                groupMap: {
                  first: {
                    apiKey: 'secret',
                    models: {
                      'production-west': {
                        deploymentName: 'private-deployment',
                        reasoningEfforts: ['low', 'high'],
                      },
                      'production-chat': { deploymentName: 'chat-deployment' },
                      'boolean-model': true,
                    },
                  },
                  second: { models: { 'production-east': { reasoningEfforts: ['medium'] } } },
                },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.azureOpenAI]?.modelReasoningEfforts).toEqual({
        'production-west': ['low', 'high'],
        'production-east': ['medium'],
      });
      expect(JSON.stringify(result)).not.toContain('private-deployment');
      expect(JSON.stringify(result)).not.toContain('secret');
    });

    it('adds no Azure efforts when no deployment declares any', async () => {
      const deps = createMockDeps({
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.azureOpenAI]: {
                groupMap: { first: { models: { 'production-chat': true } } },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.azureOpenAI]).not.toHaveProperty('modelReasoningEfforts');
    });

    it('exposes only per-model Azure nativeWebSearch booleans without raw addParams', async () => {
      const deps = createMockDeps({
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.azureOpenAI]: {
                groupMap: {
                  searchOn: {
                    apiKey: 'secret-azure-key',
                    addParams: { web_search: true, extraSecret: 'do-not-leak' },
                    models: { 'gpt-4o': true },
                  },
                  searchOff: {
                    addParams: { web_search: false },
                    models: { 'gpt-4o-mini': true },
                  },
                  dropped: {
                    addParams: { web_search: true },
                    dropParams: ['web_search'],
                    models: { 'gpt-4.1': true },
                  },
                  plain: {
                    models: { 'gpt-4': true },
                  },
                },
                modelGroupMap: {
                  'gpt-4o': { group: 'searchOn' },
                  'gpt-4o-mini': { group: 'searchOff' },
                  'gpt-4.1': { group: 'dropped' },
                  'gpt-4': { group: 'plain' },
                },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.azureOpenAI]?.nativeWebSearch).toEqual({
        'gpt-4o': true,
        'gpt-4o-mini': false,
        'gpt-4.1': false,
      });
      expect(JSON.stringify(result)).not.toContain('do-not-leak');
      expect(JSON.stringify(result)).not.toContain('secret-azure-key');
    });

    it('enables anthropic when vertex AI is configured', async () => {
      const deps = createMockDeps({
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: { [EModelEndpoint.anthropic]: { vertexConfig: { enabled: true } } },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.anthropic]).toEqual(
        expect.objectContaining({ userProvide: false }),
      );
    });

    it('merges agents config with allowedProviders', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                allowedProviders: ['openAI', 'anthropic'],
                sdkRuntimes: {
                  private: {
                    remote: { url: 'wss://private/sdk', secret: 'private-server-secret' },
                    roles: ['ADMIN'],
                  },
                },
                capabilities: [AgentCapabilities.execute_code],
                maxSubagents: 20,
                recursionLimit: 100,
                maxRecursionLimit: 80,
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.agents]?.allowedProviders).toEqual(['openAI', 'anthropic']);
      expect(result?.[EModelEndpoint.agents]).toMatchObject({
        maxSubagents: 20,
        recursionLimit: 100,
        maxRecursionLimit: 80,
      });
      expect(result?.[EModelEndpoint.agents]).not.toHaveProperty('sdkRuntimes');
    });

    it('sends nothing about the service that rates tool calls', async () => {
      const toolRating = {
        enabled: true,
        provider: 'typesafe',
        apiKey: 'private-rating-key',
        apiKeyPreview: 'private-rating-preview',
        baseURL: 'https://private-rating.example.com',
      };
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest
          .fn()
          .mockResolvedValue(appConfig({ endpoints: { [EModelEndpoint.agents]: { toolRating } } })),
      });
      const result = await createEndpointsConfigService(deps).getEndpointsConfig(fakeReq());

      expect(result).toHaveProperty(EModelEndpoint.agents);
      expect(JSON.stringify(result)).not.toMatch(/toolRating|private-rating/);
    });

    it('tells the client that agents are served over A2A only with both switches on', async () => {
      const read = async (a2a: boolean, background: boolean) => {
        const remoteApi = {
          background: { enabled: background },
          a2a: { enabled: a2a, provider: { organization: 'Acme', url: 'https://acme.example' } },
        };
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest.fn().mockResolvedValue(
            appConfig({
              endpoints: { [EModelEndpoint.agents]: agentsEndpointSchema.parse({ remoteApi }) },
            }),
          ),
        });
        const result = await createEndpointsConfigService(deps).getEndpointsConfig(fakeReq());
        expect(JSON.stringify(result)).not.toMatch(/remoteApi|acme/i);
        return result?.[EModelEndpoint.agents];
      };

      expect((await read(true, true))?.a2aServing).toBe(true);
      expect(await read(true, false)).not.toHaveProperty('a2aServing');
      expect(await read(false, true)).not.toHaveProperty('a2aServing');
    });

    it('lists the remote agents that the role may pick, by name only', async () => {
      const a2a = {
        card: 'https://travel.example/card.json',
        auth: { type: 'bearer', secret: 'private-agent-secret' },
      };
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: agentsEndpointSchema.parse({
                sdkRuntimes: {
                  travel: { a2a, roles: ['USER'], label: 'Travel desk' },
                  plain: { a2a, roles: ['USER', 'ADMIN'] },
                  hidden: { a2a, roles: ['ADMIN'] },
                  module: { module: './runtime.js', roles: ['USER'] },
                },
              }),
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const list = async (role: string) => {
        const req = fakeReq();
        Object.assign(req, { user: { id: 'u', role } });
        const result = await getEndpointsConfig(req);
        const agents = result?.[EModelEndpoint.agents];
        expect(JSON.stringify(agents)).not.toMatch(
          /travel\.example|private-agent-secret|sdkRuntimes/,
        );
        return agents;
      };

      expect((await list('USER'))?.a2aAgents).toEqual([
        { id: 'travel', label: 'Travel desk' },
        { id: 'plain', label: 'plain' },
      ]);
      expect((await list('ADMIN'))?.a2aAgents?.map(({ id }) => id)).toEqual(['plain', 'hidden']);
      expect(await list('GUEST')).not.toHaveProperty('a2aAgents');
    });

    it.each([true, false, undefined])(
      'exposes only channel availability to the agent builder when enabled=%s',
      async (enabled) => {
        const channels =
          enabled == null
            ? undefined
            : {
                enabled,
                leaseMs: 60_000,
                cleanup: { batchSize: 25 },
                nativeSessions: true,
                lifecycleReactions: true,
                signatureToleranceSeconds: 60,
                socketReconnectDelayMs: 100,
                slackApp: {
                  enabled: true,
                  clientSecret: 'private-slack-client-secret',
                  signingSecret: 'private-slack-signing-secret',
                },
              };
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest
            .fn()
            .mockResolvedValue(appConfig({ endpoints: { [EModelEndpoint.agents]: { channels } } })),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);

        const result = await getEndpointsConfig(fakeReq());

        expect(result?.[EModelEndpoint.agents]).toEqual(
          expect.objectContaining({ channels: { enabled: enabled === true } }),
        );
        expect(JSON.stringify(result)).not.toContain('private-slack');
      },
    );

    it('tells the client the server resolves prompt variables only with stableContext', async () => {
      const getConfig = async (promptCache?: { stableContext: boolean }) => {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest
            .fn()
            .mockResolvedValue(
              appConfig({ endpoints: { [EModelEndpoint.agents]: { promptCache } } }),
            ),
        });
        const result = await createEndpointsConfigService(deps).getEndpointsConfig(fakeReq());
        return result?.[EModelEndpoint.agents];
      };

      expect((await getConfig({ stableContext: true }))?.stableContext).toBe(true);
      expect(await getConfig({ stableContext: false })).not.toHaveProperty('stableContext');
    });

    it('projects only the enabled Discord switch for Settings', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest
          .fn()
          .mockResolvedValue({ [EModelEndpoint.agents]: { userProvide: false } }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                channels: {
                  enabled: true,
                  discord: { enabled: true, personalLookupConcurrency: 8 },
                },
              },
            },
          }),
        ),
      });
      const result = await createEndpointsConfigService(deps).getEndpointsConfig(fakeReq());
      expect(result?.[EModelEndpoint.agents]).toMatchObject({
        channels: { enabled: true, discord: { enabled: true } },
      });
      expect(JSON.stringify(result)).not.toContain('personalLookupConcurrency');
    });

    it.each([true, false])(
      'exposes file sharing policy to the agent builder when enabled=%s',
      async (enabled) => {
        const fileSharing = {
          enabled,
          allowSiblingSharing: false,
          maxFiles: 100,
          ttlMs: 3_600_000,
        };
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest
            .fn()
            .mockResolvedValue(
              appConfig({ endpoints: { [EModelEndpoint.agents]: { fileSharing } } }),
            ),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());

        expect(result?.[EModelEndpoint.agents]?.fileSharing).toEqual(fileSharing);
      },
    );

    describe('linkedInstructions.langfuse.enabled', () => {
      it('defaults to false when omitted from the agents config', async () => {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest
            .fn()
            .mockResolvedValue(appConfig({ endpoints: { [EModelEndpoint.agents]: {} } })),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());

        expect(result?.[EModelEndpoint.agents]?.linkedInstructions).toEqual({
          langfuse: { enabled: false },
        });
      });

      it.each([true, false])(
        'copies the switch through as configured (enabled=%s)',
        async (enabled) => {
          const deps = createMockDeps({
            loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
              [EModelEndpoint.agents]: { userProvide: false, order: 0 },
            }),
            getAppConfig: jest.fn().mockResolvedValue(
              appConfig({
                endpoints: {
                  [EModelEndpoint.agents]: {
                    linkedInstructions: {
                      timeoutMs: 5_000,
                      native: { cacheTtlMs: 60_000 },
                      langfuse: { enabled },
                    },
                  },
                },
              }),
            ),
          });
          const { getEndpointsConfig } = createEndpointsConfigService(deps);
          const result = await getEndpointsConfig(fakeReq());

          expect(result?.[EModelEndpoint.agents]?.linkedInstructions).toEqual({
            langfuse: { enabled },
          });
        },
      );
    });

    describe('skills.learning', () => {
      async function learningFor(agents: Record<string, unknown>) {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest
            .fn()
            .mockResolvedValue(appConfig({ endpoints: { [EModelEndpoint.agents]: agents } })),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());
        return result?.[EModelEndpoint.agents]?.skills?.learning;
      }

      it('reports learning as off when the agents config does not mention it', async () => {
        expect(await learningFor({})).toEqual({ enabled: false, maxMode: 'review' });
      });

      it('sends the switch and the ceiling, and keeps the limits server-side', async () => {
        expect(
          await learningFor({
            skills: {
              learning: {
                enabled: true,
                maxMode: 'review',
                maxAutomaticEditsPerTurn: 1,
                trustedTools: ['internal_search'],
                revisions: { retentionDays: 30 },
              },
            },
          }),
        ).toEqual({ enabled: true, maxMode: 'review' });
      });
    });

    it('exposes the deployment stateful environment allowlist', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                toolApproval: { enabled: false },
                statefulCodeSessions: {
                  allowedEnvironments: ['user', 'agent-user'],
                  environments: [
                    {
                      id: 'attached-vm',
                      name: 'Attached VM',
                      type: 'attached',
                      baseURL: 'https://internal-code.example.com/v1',
                      workerId: 'private-worker-route',
                      pairing: {
                        workerId: 'private-worker-route',
                        tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
                      },
                      configSchema: {
                        permissions: {
                          commandExecution: { allowed: ['ask', 'deny'], default: 'ask' },
                        },
                      },
                      default: true,
                    },
                  ],
                },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);

      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.agents]?.statefulCodeSessions).toEqual({
        allowedEnvironments: ['user', 'agent-user'],
        allowEnvironmentSelection: true,
        maxEnvironmentChoices: 32,
        approvalsEnabled: false,
        approvalModes: [],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            default: true,
            configSchema: {
              permissions: {
                commandExecution: { allowed: ['ask', 'deny'], default: 'ask' },
              },
            },
          },
        ],
      });
    });

    it.each([
      ['an artifact library', { enabled: true, origin: { url: 'https://artifacts.test' } }, true],
      ['no artifact library', {}, false],
    ])('with %s, artifact_tools is advertised: %s', async (_case, exhibits, isAdvertised) => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            exhibits: exhibitsConfigSchema.parse(exhibits),
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.artifacts, AgentCapabilities.artifact_tools],
              },
            },
          }),
        ),
      });
      const service = createEndpointsConfigService(deps);
      const capabilities = (await service.getEndpointsConfig(fakeReq()))?.[EModelEndpoint.agents]
        ?.capabilities;
      expect(capabilities?.includes(AgentCapabilities.artifact_tools)).toBe(isAdvertised);
      expect(capabilities).toContain(AgentCapabilities.artifacts);
    });

    it.each([
      ['schedules', { schedules: true }, true],
      ['no schedules', {}, false],
      ['schedules that nobody may use', { schedules: { use: false } }, false],
    ])('with %s, schedule is advertised: %s', async (_case, interfaceConfig, isAdvertised) => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            interfaceConfig,
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.schedule],
                schedule: { maxPerChat: 3, maxDays: 30, unattended: true },
              },
            },
          }),
        ),
      });
      const service = createEndpointsConfigService(deps);
      const agents = (await service.getEndpointsConfig(fakeReq()))?.[EModelEndpoint.agents];
      expect(agents?.capabilities?.includes(AgentCapabilities.schedule)).toBe(isAdvertised);
      /** The Agent Builder shows the limits; who may run unattended is the operator's matter. */
      expect(agents?.schedule).toEqual({ maxPerChat: 3, maxDays: 30 });
    });

    it.each([
      [true, { maxPerChat: 5, maxDays: 7, maxPerHour: 20 }],
      [false, undefined],
    ])('with events %s, subscribe is advertised with its limits', async (enabled, limits) => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.subscribe],
                events: { enabled },
                subscribe: { maxPerChat: 9, maxDays: 7, unattended: true },
              },
            },
          }),
        ),
      });
      const service = createEndpointsConfigService(deps);
      const agents = (await service.getEndpointsConfig(fakeReq()))?.[EModelEndpoint.agents];
      expect(agents?.capabilities?.includes(AgentCapabilities.subscribe)).toBe(enabled);
      expect(agents?.subscribe).toEqual(limits);
    });

    it.each([undefined, false, true])(
      'public approval metadata preserves attached runtime wiring with endpoint enabled=%s',
      async (enabled) => {
        const toolApproval = enabled == null ? undefined : { enabled };
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest.fn().mockResolvedValue(
            appConfig({
              endpoints: {
                [EModelEndpoint.agents]: {
                  toolApproval,
                  capabilities: [
                    AgentCapabilities.execute_code,
                    AgentCapabilities.stateful_code_sessions,
                  ],
                  statefulCodeSessions: {
                    allowedEnvironments: ['user'],
                    environments: [
                      {
                        id: 'attached',
                        name: 'Machine',
                        type: 'attached',
                        default: true,
                        owner: 'principal',
                        baseURL: 'https://internal-code.example.com',
                      },
                    ],
                  },
                },
              },
            }),
          ),
        });
        const result = await createEndpointsConfigService(deps).getEndpointsConfig(fakeReq());
        const wire: typeof result = JSON.parse(JSON.stringify(result));
        expect(wire?.[EModelEndpoint.agents]).toMatchObject({
          toolApproval: { enabled: enabled === true },
          statefulCodeSessions: {
            approvalsEnabled: enabled !== false,
            environments: [{ id: 'attached', type: 'attached', default: true }],
          },
        });
        expect(
          wire?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments?.[0],
        ).not.toHaveProperty('baseURL');
        expect(
          wire?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments?.[0],
        ).not.toHaveProperty('owner');
        expect(result?.[EModelEndpoint.agents]?.statefulCodeSessions?.approvalsEnabled).toBe(
          resolveToolApprovalPolicy({ endpoint: toolApproval, attachedCodeEnvironment: true })
            ?.enabled,
        );
      },
    );

    it('does not expose a pairing-only control plane as an execution environment', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                statefulCodeSessions: {
                  allowedEnvironments: ['user'],
                  environments: [
                    {
                      id: 'self-service',
                      name: 'Self-service',
                      type: 'attached',
                      baseURL: 'https://internal-code.example.com/v1',
                      pairing: {
                        allowPrincipalWorkers: true,
                        tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
                      },
                    },
                  ],
                },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);

      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.agents]?.statefulCodeSessions).toEqual({
        allowedEnvironments: ['user'],
        allowEnvironmentSelection: true,
        maxEnvironmentChoices: 32,
        approvalsEnabled: true,
        approvalModes: ['ask', 'acceptEdits', 'fullAccess'],
        environments: [],
      });
    });

    it.each([
      [undefined, true],
      [true, true],
      [false, undefined],
    ])(
      'advertises machine selection unless the deployment turns it off (configured: %p)',
      async (allowEnvironmentSelection, advertised) => {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest.fn().mockResolvedValue(
            appConfig({
              endpoints: {
                [EModelEndpoint.agents]: {
                  statefulCodeSessions: {
                    ...(allowEnvironmentSelection === undefined
                      ? {}
                      : { allowEnvironmentSelection }),
                  },
                },
              },
            }),
          ),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());
        const advertisedConfig = result?.[EModelEndpoint.agents]?.statefulCodeSessions;
        expect(advertisedConfig?.allowEnvironmentSelection).toBe(advertised);
        expect(advertisedConfig?.maxEnvironmentChoices).toBe(advertised ? 32 : undefined);
      },
    );

    it('does not advertise machine selection when the decision protocol is off', async () => {
      process.env.CODE_ENVIRONMENT_DECISION_VERSION = '0';
      try {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.agents]: { userProvide: false, order: 0 },
          }),
          getAppConfig: jest.fn().mockResolvedValue(
            appConfig({
              endpoints: { [EModelEndpoint.agents]: { statefulCodeSessions: {} } },
            }),
          ),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());
        expect(
          result?.[EModelEndpoint.agents]?.statefulCodeSessions?.allowEnvironmentSelection,
        ).toBeUndefined();
      } finally {
        delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
      }
    });

    it.each([
      [{ enabled: true }, ['ask']],
      [{ enabled: true, mode: 'default' }, ['ask']],
      [{ enabled: true, mode: 'dontAsk' }, ['ask']],
      [{ enabled: true, mode: 'bypass' }, ['ask', 'acceptEdits', 'fullAccess']],
    ])('exposes approval modes allowed by endpoint policy %p', async (toolApproval, expected) => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                toolApproval,
                statefulCodeSessions: {
                  allowedEnvironments: ['user'],
                  environments: [],
                },
              },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);

      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.agents]?.statefulCodeSessions?.approvalModes).toEqual(
        expected,
      );
    });

    it('merges bedrock availableRegions', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.bedrock]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.bedrock]: { availableRegions: ['us-east-1', 'eu-west-1'] },
            },
          }),
        ),
      });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);
      const result = await getEndpointsConfig(fakeReq());

      expect(result?.[EModelEndpoint.bedrock]?.availableRegions).toEqual([
        'us-east-1',
        'eu-west-1',
      ]);
    });

    it('exposes Bedrock user-provided credential options', async () => {
      const previousEnv = {
        BEDROCK_AWS_ACCESS_KEY_ID: process.env.BEDROCK_AWS_ACCESS_KEY_ID,
        BEDROCK_AWS_SECRET_ACCESS_KEY: process.env.BEDROCK_AWS_SECRET_ACCESS_KEY,
        BEDROCK_AWS_SESSION_TOKEN: process.env.BEDROCK_AWS_SESSION_TOKEN,
        BEDROCK_AWS_BEARER_TOKEN: process.env.BEDROCK_AWS_BEARER_TOKEN,
      };

      process.env.BEDROCK_AWS_ACCESS_KEY_ID = AuthType.USER_PROVIDED;
      process.env.BEDROCK_AWS_SECRET_ACCESS_KEY = AuthType.USER_PROVIDED;
      process.env.BEDROCK_AWS_SESSION_TOKEN = AuthType.USER_PROVIDED;
      process.env.BEDROCK_AWS_BEARER_TOKEN = AuthType.USER_PROVIDED;

      try {
        const deps = createMockDeps({
          loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
            [EModelEndpoint.bedrock]: { userProvide: false, order: 0 },
          }),
        });
        const { getEndpointsConfig } = createEndpointsConfigService(deps);
        const result = await getEndpointsConfig(fakeReq());

        expect(result?.[EModelEndpoint.bedrock]).toEqual(
          expect.objectContaining({
            userProvideAccessKeyId: true,
            userProvideSecretAccessKey: true,
            userProvideSessionToken: true,
            userProvideBearerToken: true,
          }),
        );
      } finally {
        Object.entries(previousEnv).forEach(([key, value]) => {
          if (value == null) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        });
      }
    });

    it('uses req.config when available instead of calling getAppConfig', async () => {
      const mockGetAppConfig = jest.fn();
      const deps = createMockDeps({ getAppConfig: mockGetAppConfig });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);

      await getEndpointsConfig(fakeReq({ config: appConfig({ endpoints: {} }) }));

      expect(mockGetAppConfig).not.toHaveBeenCalled();
    });

    it('passes userId when resolving scoped endpoint config', async () => {
      const mockGetAppConfig = jest.fn().mockResolvedValue(appConfig({ endpoints: {} }));
      const deps = createMockDeps({ getAppConfig: mockGetAppConfig });
      const { getEndpointsConfig } = createEndpointsConfigService(deps);

      await getEndpointsConfig(fakeReq({ user: { id: 'u1', role: 'USER', tenantId: 'tenant-a' } }));

      expect(mockGetAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        userId: 'u1',
        idOnTheSource: undefined,
        tenantId: 'tenant-a',
      });
    });

    /** Endpoints a grouped user gets from a group override that references `${FOO_KEY}`/`${FOO_URL}`. */
    async function getGroupScopedEndpoints(overrideEnvAllowlist?: string) {
      const groupId = new Types.ObjectId('6a0aea2172e2d59d4658c9d2');
      const getUserPrincipals = jest.fn().mockResolvedValue([
        { principalType: PrincipalType.ROLE, principalId: 'USER' },
        { principalType: PrincipalType.USER, principalId: 'u1' },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ]);
      const getApplicableConfigs = jest.fn((principals: ConfigPrincipals = []) =>
        Promise.resolve(
          principals.some(
            (principal) =>
              principal.principalType === PrincipalType.GROUP &&
              String(principal.principalId) === groupId.toString(),
          )
            ? [
                configDoc({
                  principalType: PrincipalType.GROUP,
                  principalId: groupId,
                  priority: 20,
                  isActive: true,
                  overrides: {
                    endpoints: {
                      custom: [
                        {
                          name: 'FOO',
                          apiKey: '${FOO_KEY}',
                          baseURL: '${FOO_URL}',
                          models: { default: ['foo-model'], fetch: true },
                        },
                      ],
                    },
                  },
                }),
              ]
            : [],
        ),
      );
      const { getAppConfig } = createAppConfigService({
        loadBaseConfig: jest.fn().mockResolvedValue(appConfig({ endpoints: {} })),
        setCachedTools: jest.fn().mockResolvedValue(undefined),
        getCache: jest.fn().mockReturnValue(createAppConfigCache()),
        cacheKeys: { APP_CONFIG: 'app_config' },
        getApplicableConfigs,
        getUserPrincipals,
        overrideEnvAllowlist,
      });
      const { getEndpointsConfig } = createEndpointsConfigService({
        getAppConfig,
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({}),
      });

      const result = await getEndpointsConfig(fakeReq({ user: { id: 'u1', role: 'USER' } }));

      expect(getUserPrincipals).toHaveBeenCalledWith({
        userId: 'u1',
        role: 'USER',
      });
      expect(getApplicableConfigs).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ principalType: PrincipalType.GROUP, principalId: groupId }),
        ]),
      );
      return result;
    }

    it('exposes custom endpoints from group-scoped overrides for grouped users', async () => {
      const result = await getGroupScopedEndpoints('FOO_KEY,FOO_URL');
      expect(result?.FOO).toEqual(expect.objectContaining({ type: EModelEndpoint.custom }));
    });

    it('treats env references outside the override allowlist as missing', async () => {
      const result = await getGroupScopedEndpoints();
      expect(result?.FOO).toBeUndefined();
    });
  });

  describe('checkCapability', () => {
    it('returns true when agents endpoint has the requested capability', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.execute_code],
              },
            },
          }),
        ),
      });
      const { checkCapability } = createEndpointsConfigService(deps);

      const result = await checkCapability(
        fakeReq({ body: { endpoint: EModelEndpoint.agents } }),
        AgentCapabilities.execute_code,
      );

      expect(result).toBe(true);
    });

    it('returns false when agents endpoint lacks the requested capability', async () => {
      const deps = createMockDeps({
        loadDefaultEndpointsConfig: jest.fn().mockResolvedValue({
          [EModelEndpoint.agents]: { userProvide: false, order: 0 },
        }),
        getAppConfig: jest.fn().mockResolvedValue(
          appConfig({
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.execute_code],
              },
            },
          }),
        ),
      });
      const { checkCapability } = createEndpointsConfigService(deps);

      const result = await checkCapability(
        fakeReq({ body: { endpoint: EModelEndpoint.agents } }),
        AgentCapabilities.file_search,
      );

      expect(result).toBe(false);
    });

    it('falls back to defaultAgentCapabilities for non-agents endpoints', async () => {
      const deps = createMockDeps();
      const { checkCapability } = createEndpointsConfigService(deps);

      const result = await checkCapability(
        fakeReq({ body: { endpoint: EModelEndpoint.openAI } }),
        defaultAgentCapabilities[0],
      );

      expect(result).toBe(true);
    });
  });
});

describe('defaultAgentCapabilities', () => {
  it('includes AgentCapabilities.skills so skills are enabled by default', () => {
    expect(defaultAgentCapabilities).toContain(AgentCapabilities.skills);
  });
});
