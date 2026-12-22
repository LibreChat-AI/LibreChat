import { z } from 'zod';
import { Providers } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import { EModelEndpoint, parseCompactConvo, parseEphemeralAgentId } from 'librechat-data-provider';
import type { ConverseStreamCommand, ConverseStreamOutput } from '@aws-sdk/client-bedrock-runtime';
import type { TConversation } from 'librechat-data-provider';
import type { LoadAgentDeps } from './load';
import {
  loadAgent,
  loadEphemeralAgent,
  withoutDisabledCopy,
  createMarketplaceAwareAgentLoader,
} from './load';
import { initializeBedrock } from '~/endpoints/bedrock/initialize';
import { loadAddedAgent } from './added';
import { resolveSender } from './sender';
import { createRun } from './run';

const deps: LoadAgentDeps = {
  getAgent: async () => null,
  getMCPServerTools: async () => null,
};

const baseReq = {
  user: { id: 'user-1' },
  config: {
    modelSpecs: { list: [{ name: 'my-opus-spec', label: 'Spec Label' }] },
  },
  body: {},
} as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'];

async function idFor(modelParameters: Record<string, unknown>) {
  const agent = await loadEphemeralAgent(
    {
      req: baseReq,
      spec: 'my-opus-spec',
      endpoint: 'my-custom-endpoint',
      model_parameters: modelParameters as never,
    },
    deps,
  );
  return agent?.id;
}

/**
 * Documents the #14253 Bug 2 mechanism: the ephemeral agent id (LangGraph node /
 * HITL checkpoint namespace) is derived from `sender = modelLabel ?? modelSpec.label`.
 * When the resume drops `modelLabel`, the id drifts and the paused checkpoint can't be
 * re-entered. The fix keeps `modelLabel` across resume (RESUME_CONTEXT_KEYS), so the
 * original and resumed ids stay equal.
 */
describe('loadEphemeralAgent ephemeral id stability (#14253 Bug 2)', () => {
  test('id changes when modelLabel is lost vs preserved', async () => {
    const withLabel = await idFor({ model: 'claude-opus-4', modelLabel: 'My Opus' });
    const withoutLabel = await idFor({ model: 'claude-opus-4' });
    expect(withLabel).toBeTruthy();
    expect(withoutLabel).toBeTruthy();
    // Original turn (has modelLabel) vs a resume that dropped it → different namespace.
    expect(withLabel).not.toEqual(withoutLabel);
  });

  test('id is stable when modelLabel is preserved across turns', async () => {
    const a = await idFor({ model: 'claude-opus-4', modelLabel: 'My Opus' });
    const b = await idFor({ model: 'claude-opus-4', modelLabel: 'My Opus' });
    expect(a).toEqual(b);
  });
});

/** Custom endpoints carry their configured name in `endpoint` at runtime,
 *  which `TEndpointOption` types as `EModelEndpoint`. */
const customEndpointOption = {
  endpoint: 'my-custom-endpoint' as EModelEndpoint,
  model: 'claude-opus-4',
};

describe('loadEphemeralAgent → resolveSender parity', () => {
  test('the persisted sender matches the spec label encoded into the agent id', async () => {
    const agent = await loadEphemeralAgent(
      {
        req: baseReq,
        spec: 'my-opus-spec',
        endpoint: 'my-custom-endpoint',
        model_parameters: { model: 'claude-opus-4' } as never,
      },
      deps,
    );
    expect(agent?.id).toBeTruthy();
    const sender = resolveSender({
      agent: { id: agent?.id },
      specLabel: 'Spec Label',
      endpointOption: customEndpointOption,
    });
    expect(sender).toBe('Spec Label');
    expect(sender).toBe(parseEphemeralAgentId(agent?.id ?? '')?.sender);
  });

  test('a user modelLabel wins over the spec label in the persisted sender', async () => {
    const agent = await loadEphemeralAgent(
      {
        req: baseReq,
        spec: 'my-opus-spec',
        endpoint: 'my-custom-endpoint',
        model_parameters: { model: 'claude-opus-4', modelLabel: 'My Opus' } as never,
      },
      deps,
    );
    const sender = resolveSender({
      agent: { id: agent?.id },
      specLabel: 'Spec Label',
      endpointOption: { ...customEndpointOption, modelLabel: 'My Opus' },
    });
    expect(sender).toBe('My Opus');
    expect(sender).toBe(parseEphemeralAgentId(agent?.id ?? '')?.sender);
  });
});

describe('disabled Marketplace copies', () => {
  const disabled = { id: 'agent_copy', marketplace: { disabled: true } };
  const live = { id: 'agent_live', marketplace: { disabled: false } };

  it('are treated as not found by every agent load path', async () => {
    const req = { user: { id: 'user-1' }, config: {}, body: {} } as never;
    const getAgent = (async ({ id }: { id: string }) =>
      id === disabled.id ? { ...disabled } : { ...live }) as unknown as LoadAgentDeps['getAgent'];
    const loaded = { ...deps, getAgent };
    expect(await loadAgent({ req, agent_id: disabled.id } as never, loaded)).toBeNull();
    expect(
      await loadAddedAgent(
        { req, conversation: { agent_id: disabled.id } } as never,
        loaded as never,
      ),
    ).toBeNull();
    expect(withoutDisabledCopy(disabled)).toBeNull();
    expect(await loadAgent({ req, agent_id: live.id } as never, loaded)).toMatchObject({
      id: live.id,
    });
  });

  it('wraps a getAgent lookup so a disabled copy resolves to null', async () => {
    const getAgent = createMarketplaceAwareAgentLoader(async ({ id }: { id: string }) =>
      id === disabled.id ? disabled : live,
    );
    expect(await getAgent({ id: disabled.id })).toBeNull();
    expect(await getAgent({ id: live.id })).toBe(live);
  });
});

const BEDROCK_SYNTHETIC_EVENTS: ConverseStreamOutput[] = [
  { messageStart: { role: 'assistant' } },
  { contentBlockDelta: { delta: { text: 'Hello COPPER ROBIN.' }, contentBlockIndex: 0 } },
  { contentBlockStop: { contentBlockIndex: 0 } },
  { messageStop: { stopReason: 'end_turn' } },
  {
    metadata: {
      usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      metrics: { latencyMs: 1 },
    },
  },
];

async function* bedrockStreamOf(
  events: ConverseStreamOutput[],
): AsyncGenerator<ConverseStreamOutput> {
  for (const event of events) {
    yield event;
  }
}

describe('Bedrock custom instructions (system field)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function runBedrockConverseTurn({
    body,
    added = false,
    tools = [],
  }: {
    body: Record<string, unknown>;
    added?: boolean;
    tools?: DynamicStructuredTool[];
  }): Promise<{
    command: ConverseStreamCommand;
    llmConfig: Record<string, unknown>;
  }> {
    const endpoint = EModelEndpoint.bedrock;
    const req = {
      user: { id: 'user-1' },
      body: added ? {} : body,
      config: { endpoints: { bedrock: {} } },
    };
    const parsedBody = parseCompactConvo({
      endpoint,
      conversation: body as Partial<TConversation>,
    }) as Record<string, unknown>;
    const agent = added
      ? await loadAddedAgent(
          {
            req: req as unknown as Parameters<typeof loadAddedAgent>[0]['req'],
            conversation: body as unknown as TConversation,
          },
          deps,
        )
      : await loadEphemeralAgent(
          {
            req: req as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'],
            endpoint,
            model_parameters: parsedBody as never,
          },
          deps,
        );

    expect(agent).not.toBeNull();
    expect(agent?.model_parameters).not.toHaveProperty('system');

    const { llmConfig } = await initializeBedrock({
      runtime: {
        appConfig: req.config as never,
        user: req.user as never,
        requestBody: {},
      },
      endpoint,
      model_parameters: {
        ...(agent!.model_parameters as Record<string, unknown>),
        ...(!added ? parsedBody : undefined),
        model: agent!.model ?? undefined,
        region: 'us-east-1',
      },
      db: { getUserKey: async () => '' } as never,
    });

    const client = new BedrockRuntimeClient({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    const commands: ConverseStreamCommand[] = [];
    jest.spyOn(client, 'send').mockImplementation(async (command) => {
      commands.push(command as ConverseStreamCommand);
      return {
        stream: bedrockStreamOf(BEDROCK_SYNTHETIC_EVENTS),
        $metadata: {},
      };
    });

    const run = await createRun({
      runId: 'bedrock-system-test',
      signal: new AbortController().signal,
      messages: [new HumanMessage('Give a brief greeting.')],
      tokenCounter: () => 1,
      agents: [
        {
          ...agent!,
          provider: Providers.BEDROCK,
          endpoint: EModelEndpoint.bedrock,
          tools,
          model_parameters: {
            ...llmConfig,
            client,
          },
        } as never,
      ],
    });

    await run.processStream(
      { messages: [new HumanMessage('Give a brief greeting.')] },
      { configurable: { thread_id: 'bedrock-system-thread' }, recursionLimit: 10, version: 'v2' },
    );

    expect(commands).toHaveLength(1);
    return {
      command: commands[0],
      llmConfig: llmConfig as Record<string, unknown>,
    };
  }

  function countPhraseInSystem(command: ConverseStreamCommand, phrase: string): number {
    const blocks = command.input.system ?? [];
    return blocks.reduce((total, block) => {
      const text = 'text' in block && typeof block.text === 'string' ? block.text : '';
      return total + (text.split(phrase).length - 1);
    }, 0);
  }

  test.each([
    {
      label: 'primary Bedrock Claude with tool and high effort',
      model: 'global.anthropic.claude-fable-5-2',
      added: false,
      extra: { effort: 'high' },
      withTool: true,
    },
    {
      label: 'added pane Bedrock Claude',
      model: 'global.anthropic.claude-fable-5-2',
      added: true,
      extra: {},
      withTool: false,
    },
    {
      label: 'primary Bedrock Moonshot',
      model: 'moonshot.kimi-k2-thinking',
      added: false,
      extra: {},
      withTool: false,
    },
    {
      label: 'added pane Bedrock Moonshot',
      model: 'moonshot.kimi-k2-thinking',
      added: true,
      extra: {},
      withTool: false,
    },
  ])(
    'delivers system custom instructions once at the AWS SDK boundary for $label',
    async ({ model, added, extra, withTool }) => {
      const instruction = 'Include the phrase COPPER ROBIN in your next reply';
      const weatherTool = new DynamicStructuredTool({
        name: 'lookup_weather',
        description: 'Look up weather for a city',
        schema: z.object({ city: z.string() }),
        func: async () => 'sunny',
      });

      const { command, llmConfig } = await runBedrockConverseTurn({
        body: {
          endpoint: EModelEndpoint.bedrock,
          model,
          system: instruction,
          ...extra,
        },
        added,
        tools: withTool ? [weatherTool] : [],
      });

      expect(countPhraseInSystem(command, 'COPPER ROBIN')).toBe(1);
      expect(command.input.messages?.[0]?.content?.[0]).toMatchObject({
        text: 'Give a brief greeting.',
      });
      expect(llmConfig).not.toHaveProperty('system');
      const amrf = command.input.additionalModelRequestFields as
        | Record<string, unknown>
        | undefined;
      expect(amrf?.system).toBeUndefined();

      if (withTool) {
        expect(amrf?.output_config).toEqual({ effort: 'high' });
        const toolNames = (command.input.toolConfig?.tools ?? [])
          .map((tool) => tool.toolSpec?.name)
          .filter(Boolean);
        expect(toolNames).toContain('lookup_weather');
      }
    },
  );

  test('prefers the active Bedrock panel field when both system and promptPrefix are set, and ignores empty strings', async () => {
    const claudeReq = {
      user: { id: 'user-1' },
      body: {},
      config: { endpoints: { bedrock: {} } },
    } as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'];

    const claudeWithBlankPrefix = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
          promptPrefix: '',
          system: 'COPPER ROBIN',
        } as never,
      },
      deps,
    );
    expect(claudeWithBlankPrefix?.instructions).toBe('COPPER ROBIN');

    const claudeWithBoth = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
          promptPrefix: 'Stale Nova instruction',
          system: 'Active Claude instruction',
        } as never,
      },
      deps,
    );
    expect(claudeWithBoth?.instructions).toBe('Active Claude instruction');

    const moonshotWithBoth = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'moonshotai.kimi-k2.5',
          promptPrefix: 'Stale instruction',
          system: 'Active Moonshot instruction',
        } as never,
      },
      deps,
    );
    expect(moonshotWithBoth?.instructions).toBe('Active Moonshot instruction');

    const novaWithBoth = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'amazon.nova-pro-v1:0',
          promptPrefix: 'Active Nova instruction',
          system: 'Stale Claude instruction',
        } as never,
      },
      deps,
    );
    expect(novaWithBoth?.instructions).toBe('Active Nova instruction');

    const claudeExplicitClear = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
          promptPrefix: 'Stale Nova instruction',
          system: '',
        } as never,
      },
      deps,
    );
    expect(claudeExplicitClear?.instructions).toBe('');

    const novaExplicitClear = await loadEphemeralAgent(
      {
        req: claudeReq,
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'amazon.nova-pro-v1:0',
          promptPrefix: '',
          system: 'Stale Claude instruction',
        } as never,
      },
      deps,
    );
    expect(novaExplicitClear?.instructions).toBe('');
  });

  test('supports custom endpoints with defaultParamsEndpoint bedrock and ignores system on non-Bedrock endpoints', async () => {
    const customBedrockReq = {
      user: { id: 'user-1' },
      body: {},
      config: {
        endpoints: {
          custom: [
            {
              name: 'MyBedrockProxy',
              customParams: { defaultParamsEndpoint: EModelEndpoint.bedrock },
            },
          ],
        },
      },
    } as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'];

    const customBedrock = await loadEphemeralAgent(
      {
        req: customBedrockReq,
        endpoint: 'MyBedrockProxy',
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
          system: 'COPPER ROBIN',
        } as never,
      },
      deps,
    );
    expect(customBedrock?.instructions).toBe('COPPER ROBIN');
    expect(customBedrock?.model_parameters).not.toHaveProperty('system');

    const openAI = await loadEphemeralAgent(
      {
        req: {
          user: { id: 'user-1' },
          body: { system: 'Should not inject' },
          config: {},
        } as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'],
        endpoint: EModelEndpoint.openAI,
        model_parameters: { model: 'gpt-4o', system: 'Should not inject' } as never,
      },
      deps,
    );
    expect(openAI?.instructions).toBeUndefined();
  });

  test('respects enforced Bedrock model specs without falling back to client body instructions', async () => {
    const enforcedConfig = {
      modelSpecs: {
        enforce: true,
        list: [
          {
            name: 'locked-bedrock',
            label: 'Locked Bedrock',
            preset: {
              endpoint: EModelEndpoint.bedrock,
              model: 'global.anthropic.claude-fable-5-2',
              system: 'Spec private system',
            },
          },
          {
            name: 'locked-empty',
            label: 'Locked Empty',
            preset: {
              endpoint: EModelEndpoint.bedrock,
              model: 'global.anthropic.claude-fable-5-2',
            },
          },
        ],
      },
    };

    const withSpecSystem = await loadEphemeralAgent(
      {
        req: {
          user: { id: 'user-1' },
          body: { promptPrefix: 'Client override attempt' },
          config: enforcedConfig,
        } as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'],
        spec: 'locked-bedrock',
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
          system: 'Spec private system',
        } as never,
      },
      deps,
    );
    expect(withSpecSystem?.instructions).toBe('Spec private system');

    const withEmptySpec = await loadEphemeralAgent(
      {
        req: {
          user: { id: 'user-1' },
          body: { system: 'Client system attempt', promptPrefix: 'Client prefix attempt' },
          config: enforcedConfig,
        } as unknown as Parameters<typeof loadEphemeralAgent>[0]['req'],
        spec: 'locked-empty',
        endpoint: EModelEndpoint.bedrock,
        model_parameters: {
          model: 'global.anthropic.claude-fable-5-2',
        } as never,
      },
      deps,
    );
    expect(withEmptySpec?.instructions).toBeUndefined();

    const addedWithSpecSystem = await loadAddedAgent(
      {
        req: {
          user: { id: 'user-1' },
          body: {},
          config: enforcedConfig,
        } as unknown as Parameters<typeof loadAddedAgent>[0]['req'],
        conversation: {
          endpoint: EModelEndpoint.bedrock,
          model: 'global.anthropic.claude-fable-5-2',
          spec: 'locked-bedrock',
          system: 'Client override attempt',
        } as unknown as TConversation,
      },
      deps,
    );
    expect(addedWithSpecSystem?.instructions).toBe('Spec private system');
    expect(addedWithSpecSystem?.model_parameters).not.toHaveProperty('system');
  });
});
