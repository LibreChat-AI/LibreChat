import {
  ErrorTypes,
  EModelEndpoint,
  MAX_SUBAGENTS,
  setMaxSubagents,
  MAX_SUBAGENT_GRAPH_NODES,
  MAX_GRAPH_SUBAGENT_MEMBERS,
  Providers,
  ViolationTypes,
  agentsEndpointSchema,
} from 'librechat-data-provider';
import type { Agent, TModelsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import {
  agentCreateSchema,
  agentUpdateSchema,
  agentSubagentsSchema,
  validateAgentModel,
  bindViolationReporter,
  assertAgentModelAllowed,
} from './validation';
import {
  MAX_TOOL_OPTION_KEY_LENGTH,
  MAX_TOOL_OPTION_ENTRIES,
  MAX_TOOL_OPTION_KEY_BYTES,
} from './options';
import { AgentModelPolicyError } from './errors';

const validGroupId = '507f1f77bcf86cd799439011';
const validPromptId = '507f191e810c19729de860ea';

describe('agent Git identity validation', () => {
  const base = { provider: 'openAI', model: 'gpt-4o-mini', tools: [] };

  it('accepts and trims a valid commit identity', () => {
    expect(
      agentCreateSchema.parse({
        ...base,
        git_identity: { name: '  Coding Agent  ', email: '  agent@example.com  ' },
      }).git_identity,
    ).toEqual({ name: 'Coding Agent', email: 'agent@example.com' });
  });

  it('accepts a GitHub App bot noreply address for commit attribution', () => {
    const git_identity = {
      name: 'Lia',
      email: '328778573+lia-by-librechat[bot]@users.noreply.github.com',
    };
    expect(agentCreateSchema.parse({ ...base, git_identity }).git_identity).toEqual(git_identity);
  });

  it.each([
    { name: '', email: 'agent@example.com' },
    { name: 'Coding Agent\nInjected', email: 'agent@example.com' },
    { name: 'Coding Agent', email: 'not-an-email' },
    { name: 'Coding Agent', email: 'lia-by-librechat[bot]@users.noreply.github.com' },
    { name: 'Coding Agent', email: '328778573+lia-by-librechat[bot]@example.com' },
  ])('rejects an unsafe or incomplete identity: %j', (git_identity) => {
    expect(agentCreateSchema.safeParse({ ...base, git_identity }).success).toBe(false);
  });

  it.each(['create', 'update'] as const)(
    'rejects an oversized git email on %s without passing it to a regex',
    (operation) => {
      const schema = operation === 'create' ? agentCreateSchema : agentUpdateSchema;
      const email = `1+${'a'.repeat(128_000)}!`;
      const regexCheck = jest.spyOn(RegExp.prototype, 'test');

      const result = schema.safeParse({ ...base, git_identity: { name: 'Lia', email } });
      const regexCheckedEmail = regexCheck.mock.calls.some(
        ([value], index) =>
          value === email && !regexCheck.mock.contexts[index].source.startsWith('[\\uD800'),
      );
      regexCheck.mockRestore();

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toContainEqual(
          expect.objectContaining({
            code: 'too_big',
            maximum: 254,
            path: ['git_identity', 'email'],
          }),
        );
      }
      expect(regexCheckedEmail).toBe(false);
    },
  );

  it('accepts null only when updating to clear a configured identity', () => {
    expect(agentCreateSchema.safeParse({ ...base, git_identity: null }).success).toBe(false);
    expect(agentUpdateSchema.parse({ git_identity: null })).toEqual({ git_identity: null });
  });
});

describe('agent instructions-prompt link validation', () => {
  const base = { provider: 'openAI', model: 'gpt-4o-mini', tools: [] };

  it('accepts a production selection on create and update', () => {
    const instructionsPrompt = {
      source: 'native' as const,
      groupId: validGroupId,
      selection: { type: 'production' as const },
    };
    expect(agentCreateSchema.parse({ ...base, instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
    expect(agentUpdateSchema.parse({ instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
  });

  it('accepts an exact selection with a valid promptId', () => {
    const instructionsPrompt = {
      source: 'native' as const,
      groupId: validGroupId,
      selection: { type: 'exact' as const, promptId: validPromptId },
    };
    expect(agentCreateSchema.parse({ ...base, instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
  });

  it('accepts null on create and update to keep or remove the link', () => {
    expect(
      agentCreateSchema.parse({ ...base, instructionsPrompt: null }).instructionsPrompt,
    ).toBeNull();
    expect(agentUpdateSchema.parse({ instructionsPrompt: null }).instructionsPrompt).toBeNull();
  });

  it('rejects a malformed groupId', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: 'not-an-object-id',
          selection: { type: 'production' },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects a malformed promptId on an exact selection', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: validGroupId,
          selection: { type: 'exact', promptId: 'not-an-object-id' },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown source', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'other',
          groupId: validGroupId,
          selection: { type: 'production' },
        },
      }).success,
    ).toBe(false);
  });

  it('accepts a Langfuse production selection', () => {
    const instructionsPrompt = {
      source: 'langfuse' as const,
      groupId: validGroupId,
      selection: { type: 'production' as const },
    };
    expect(agentCreateSchema.parse({ ...base, instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
    expect(agentUpdateSchema.parse({ instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
  });

  it('accepts a Langfuse exact-version selection', () => {
    const instructionsPrompt = {
      source: 'langfuse' as const,
      groupId: validGroupId,
      selection: { type: 'exact' as const, version: 3 },
    };
    expect(agentCreateSchema.parse({ ...base, instructionsPrompt }).instructionsPrompt).toEqual(
      instructionsPrompt,
    );
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3'])(
    'rejects an invalid Langfuse version: %j',
    (version) => {
      expect(
        agentCreateSchema.safeParse({
          ...base,
          instructionsPrompt: {
            source: 'langfuse',
            groupId: validGroupId,
            selection: { type: 'exact', version },
          },
        }).success,
      ).toBe(false);
    },
  );

  it('rejects a Langfuse link using the retired "version" selection type', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'langfuse',
          groupId: validGroupId,
          selection: { type: 'version', version: 3 },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects a Langfuse exact selection carrying a promptId', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'langfuse',
          groupId: validGroupId,
          selection: { type: 'exact', promptId: validPromptId },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects extra keys on a Langfuse link and on its selection', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'langfuse',
          groupId: validGroupId,
          selection: { type: 'production' },
          extra: true,
        },
      }).success,
    ).toBe(false);
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'langfuse',
          groupId: validGroupId,
          selection: { type: 'exact', version: 3, extra: true },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects a native link with an exact selection carrying a version instead of a promptId', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: validGroupId,
          selection: { type: 'exact', version: 3 },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown selection type', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: validGroupId,
          selection: { type: 'staging' },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects extra keys on the link and on the selection', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: validGroupId,
          selection: { type: 'production' },
          extra: true,
        },
      }).success,
    ).toBe(false);
    expect(
      agentCreateSchema.safeParse({
        ...base,
        instructionsPrompt: {
          source: 'native',
          groupId: validGroupId,
          selection: { type: 'production', extra: true },
        },
      }).success,
    ).toBe(false);
  });

  it('keeps the field on both create and update schemas instead of stripping it', () => {
    const instructionsPrompt = {
      source: 'native' as const,
      groupId: validGroupId,
      selection: { type: 'production' as const },
    };
    expect(agentCreateSchema.parse({ ...base, instructionsPrompt })).toMatchObject({
      instructionsPrompt,
    });
    expect(agentUpdateSchema.parse({ instructionsPrompt })).toMatchObject({
      instructionsPrompt,
    });
  });
});

describe('agentSubagentsSchema', () => {
  const graph = {
    type: 'research_team',
    name: 'Research team',
    description: 'Researches and writes a final answer',
    agent_ids: ['agent_researcher', 'agent_writer'],
    edges: [{ from: 'agent_researcher', to: 'agent_writer', edgeType: 'direct' as const }],
    entry_agent_id: 'agent_researcher',
    result_agent_id: 'agent_writer',
  };

  it('accepts enabled:true with a list within the cap', () => {
    const result = agentSubagentsSchema.safeParse({
      enabled: true,
      allowSelf: false,
      agent_ids: ['agent_1', 'agent_2'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts the feature-off shape (enabled:false, no agents)', () => {
    const result = agentSubagentsSchema.safeParse({ enabled: false });
    expect(result.success).toBe(true);
  });

  it('rejects agent_ids longer than MAX_SUBAGENTS', () => {
    const oversized = Array.from({ length: MAX_SUBAGENTS + 1 }, (_, i) => `agent_${i}`);
    const result = agentSubagentsSchema.safeParse({
      enabled: true,
      agent_ids: oversized,
    });
    expect(result.success).toBe(false);
  });

  it('accepts exactly MAX_SUBAGENTS entries', () => {
    const atCap = Array.from({ length: MAX_SUBAGENTS }, (_, i) => `agent_${i}`);
    const result = agentSubagentsSchema.safeParse({
      enabled: true,
      agent_ids: atCap,
    });
    expect(result.success).toBe(true);
  });

  it('accepts above the default cap when the configured limit is raised', () => {
    setMaxSubagents(MAX_SUBAGENTS + 10);
    const raised = Array.from({ length: MAX_SUBAGENTS + 5 }, (_, i) => `agent_${i}`);
    const result = agentSubagentsSchema.safeParse({
      enabled: true,
      agent_ids: raised,
    });
    setMaxSubagents(undefined);
    expect(result.success).toBe(true);
  });

  it('rejects above the raised cap and resets on invalid configured values', () => {
    const oversized = Array.from({ length: MAX_SUBAGENTS + 11 }, (_, i) => `agent_${i}`);

    setMaxSubagents(MAX_SUBAGENTS + 10);
    const overRaised = agentSubagentsSchema.safeParse({
      enabled: true,
      agent_ids: oversized,
    });

    setMaxSubagents(MAX_SUBAGENTS + 100);
    const afterInvalid = agentSubagentsSchema.safeParse({
      enabled: true,
      agent_ids: oversized,
    });

    setMaxSubagents(undefined);
    expect(overRaised.success).toBe(false);
    expect(afterInvalid.success).toBe(false);
  });

  it('accepts an explicit bounded graph subagent', () => {
    expect(
      agentSubagentsSchema.safeParse({ enabled: true, allowSelf: false, graphs: [graph] }).success,
    ).toBe(true);
  });

  it('accepts a one-member graph with no edges', () => {
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [
          {
            ...graph,
            agent_ids: ['agent_solo'],
            edges: [],
            entry_agent_id: 'agent_solo',
            result_agent_id: 'agent_solo',
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('accepts excludeResults:false without an edge prompt', () => {
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [
          {
            ...graph,
            edges: [{ ...graph.edges[0], excludeResults: false }],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('rejects configurations above the aggregate unique-agent cap', () => {
    const firstAgentIds = Array.from(
      { length: MAX_GRAPH_SUBAGENT_MEMBERS },
      (_, index) => `first_${index}`,
    );
    const secondAgentIds = Array.from(
      { length: MAX_SUBAGENT_GRAPH_NODES - MAX_GRAPH_SUBAGENT_MEMBERS + 1 },
      (_, index) => `second_${index}`,
    );
    const toChain = (agentIds: string[]) =>
      agentIds.slice(1).map((agentId, index) => ({
        from: agentIds[index],
        to: agentId,
        edgeType: 'direct' as const,
      }));

    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [
          {
            ...graph,
            type: 'first_team',
            agent_ids: firstAgentIds,
            edges: toChain(firstAgentIds),
            entry_agent_id: firstAgentIds[0],
            result_agent_id: firstAgentIds[firstAgentIds.length - 1],
          },
          {
            ...graph,
            type: 'second_team',
            agent_ids: secondAgentIds,
            edges: toChain(secondAgentIds),
            entry_agent_id: secondAgentIds[0],
            result_agent_id: secondAgentIds[secondAgentIds.length - 1],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('rejects graph members outside the cap and edges outside the member set', () => {
    const oversizedAgentIds = Array.from(
      { length: MAX_GRAPH_SUBAGENT_MEMBERS + 1 },
      (_, index) => `agent_${index}`,
    );
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [{ ...graph, agent_ids: oversizedAgentIds }],
      }).success,
    ).toBe(false);
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [
          {
            ...graph,
            edges: [{ from: 'agent_researcher', to: 'agent_unknown', edgeType: 'direct' }],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('rejects handoff edges and spawn-type collisions', () => {
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        graphs: [{ ...graph, edges: [{ ...graph.edges[0], edgeType: 'handoff' }] }],
      }).success,
    ).toBe(false);
    expect(
      agentSubagentsSchema.safeParse({
        enabled: true,
        allowSelf: false,
        agent_ids: ['research_team'],
        graphs: [graph],
      }).success,
    ).toBe(false);
  });
});

describe('agentCreateSchema with subagents', () => {
  const base = {
    provider: 'openAI',
    model: 'gpt-4o-mini',
    tools: [],
  };

  it('passes with subagents omitted', () => {
    const result = agentCreateSchema.safeParse(base);
    expect(result.success).toBe(true);
  });

  it('passes with a valid subagents config', () => {
    const result = agentCreateSchema.safeParse({
      ...base,
      subagents: { enabled: true, allowSelf: true, agent_ids: [] },
    });
    expect(result.success).toBe(true);
  });

  it.each([true, false])('preserves the explicit file sharing choice %s', (shareFiles) => {
    const result = agentCreateSchema.parse({
      ...base,
      subagents: { enabled: true, shareFiles },
    });
    expect(result.subagents?.shareFiles).toBe(shareFiles);
    expect(agentUpdateSchema.parse({ subagents: { shareFiles } }).subagents?.shareFiles).toBe(
      shareFiles,
    );
  });

  it('accepts the current-agent placeholder in a graph subagent', () => {
    const result = agentCreateSchema.safeParse({
      ...base,
      subagents: {
        enabled: true,
        graphs: [
          {
            type: 'self_review',
            name: 'Self review',
            description: 'Runs the new agent in an isolated context',
            agent_ids: [''],
            edges: [],
            entry_agent_id: '',
            result_agent_id: '',
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects when subagents.agent_ids exceeds the cap', () => {
    const oversized = Array.from({ length: MAX_SUBAGENTS + 1 }, (_, i) => `agent_${i}`);
    const result = agentCreateSchema.safeParse({
      ...base,
      subagents: { enabled: true, agent_ids: oversized },
    });
    expect(result.success).toBe(false);
  });

  it('strips runtime-populated files from every tool resource', () => {
    const forgedFile = {
      file_id: 'forged',
      filepath: '/etc/passwd',
      source: 'local',
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: 'attacker',
          storage_session_id: 'missing',
          file_id: 'missing',
        },
      },
    };
    const result = agentCreateSchema.parse({
      ...base,
      tool_resources: {
        execute_code: { file_ids: ['execute'], files: [forgedFile] },
        file_search: { file_ids: ['search'], files: [forgedFile] },
        image_edit: { file_ids: ['image'], files: [forgedFile] },
        context: { file_ids: ['context'], files: [forgedFile] },
        ocr: { file_ids: ['ocr'], files: [forgedFile] },
      },
    });

    expect(result.tool_resources).toEqual({
      execute_code: { file_ids: ['execute'] },
      file_search: { file_ids: ['search'] },
      image_edit: { file_ids: ['image'] },
      context: { file_ids: ['context'] },
      ocr: { file_ids: ['ocr'] },
    });
  });
});

describe('stateful code environments', () => {
  it('rejects a machine list above the wire safety ceiling before any persistence', () => {
    expect(
      agentUpdateSchema.safeParse({
        code_environment_ids: Array.from({ length: 129 }, (_, i) => `machine-${i}`),
      }).success,
    ).toBe(false);
  });
  it.each([{ value: ['machine-a', 'machine-b'] }, { value: [] }])(
    'accepts an explicit machine allowlist of $value',
    ({ value }) => {
      expect(agentUpdateSchema.parse({ code_environment_ids: value })).toEqual({
        code_environment_ids: value,
      });
    },
  );
  it.each([{ value: true }, { value: ['bad/path'] }, { value: [1] }])(
    'rejects malformed machine allowlists',
    ({ value }) => {
      expect(agentUpdateSchema.safeParse({ code_environment_ids: value }).success).toBe(false);
    },
  );
  it.each(['user', 'agent-user', 'conversation'])('accepts %s', (environment) => {
    const result = agentCreateSchema.safeParse({
      provider: 'openAI',
      model: 'gpt-4o-mini',
      tools: [],
      stateful_code_sessions: true,
      stateful_code_environment: environment,
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown environment scopes', () => {
    const result = agentUpdateSchema.safeParse({
      stateful_code_environment: 'agent',
    });
    expect(result.success).toBe(false);
  });
});

describe('agent text-only switch', () => {
  it('keeps the switch on create and update', () => {
    const created = agentCreateSchema.parse({
      provider: 'openAI',
      model: 'gpt-4o-mini',
      text_only: true,
    });
    expect(created.text_only).toBe(true);
    expect(agentUpdateSchema.parse({ text_only: false })).toEqual({ text_only: false });
  });

  it('rejects a switch that is not a boolean', () => {
    expect(agentUpdateSchema.safeParse({ text_only: 'yes' }).success).toBe(false);
  });
});

describe('what callers of an agent may change', () => {
  it.each(['allow_parameter_overrides', 'allow_caller_instructions'])(
    'takes %s as on, off or not set',
    (field) => {
      for (const value of [true, false, null]) {
        expect(agentUpdateSchema.parse({ [field]: value })).toEqual({ [field]: value });
        expect(
          agentCreateSchema.parse({ provider: 'openAI', model: 'gpt-4o-mini', [field]: value }),
        ).toMatchObject({ [field]: value });
      }
      expect(agentUpdateSchema.safeParse({ [field]: 'yes' }).success).toBe(false);
    },
  );
});

describe('what an agent does with memories', () => {
  it('is read, none or not set', () => {
    for (const memory_access of ['read', 'none', null]) {
      expect(agentUpdateSchema.parse({ memory_access })).toEqual({ memory_access });
    }
    /** The memory tool says so, and nothing else. */
    expect(agentUpdateSchema.safeParse({ memory_access: 'edit' }).success).toBe(false);
  });
});

describe('agentUpdateSchema with subagents', () => {
  it('accepts a partial update with only the disabled flag set', () => {
    const result = agentUpdateSchema.safeParse({
      subagents: { enabled: false, allowSelf: true, agent_ids: [] },
    });
    expect(result.success).toBe(true);
  });

  it('rejects oversized agent_ids on update', () => {
    const oversized = Array.from({ length: MAX_SUBAGENTS + 3 }, (_, i) => `agent_${i}`);
    const result = agentUpdateSchema.safeParse({
      subagents: { enabled: true, agent_ids: oversized },
    });
    expect(result.success).toBe(false);
  });

  it('strips runtime-populated files from partial updates', () => {
    const result = agentUpdateSchema.parse({
      tool_resources: {
        execute_code: {
          file_ids: ['kept'],
          files: [{ file_id: 'forged', filepath: '/etc/passwd', source: 'local' }],
        },
      },
    });

    expect(result.tool_resources).toEqual({
      execute_code: { file_ids: ['kept'] },
    });
  });
});

describe('validateAgentModel', () => {
  const reportViolation = jest.fn().mockResolvedValue(undefined);
  const catalog = (models: TModelsConfig) => jest.fn(async (): Promise<TModelsConfig> => models);

  beforeEach(() => {
    reportViolation.mockClear();
  });

  it('accepts a model in the endpoint catalog and requests only the agent provider', async () => {
    const getEndpointModels = catalog({ [EModelEndpoint.openAI]: ['gpt-4o'] });

    const result = await validateAgentModel({
      agent: { provider: EModelEndpoint.openAI, model: 'gpt-4o' } as Agent,
      getEndpointModels,
      reportViolation,
    });

    expect(result).toEqual({ isValid: true });
    expect(getEndpointModels).toHaveBeenCalledTimes(1);
    expect(getEndpointModels).toHaveBeenCalledWith(EModelEndpoint.openAI);
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('rejects an agent without a model before loading any models', async () => {
    const getEndpointModels = catalog({ [EModelEndpoint.openAI]: ['gpt-4o'] });

    const result = await validateAgentModel({
      agent: { provider: EModelEndpoint.openAI, model: '' } as Agent,
      getEndpointModels,
      reportViolation,
    });

    expect(result).toEqual({
      isValid: false,
      error: { message: `{ "type": "${ErrorTypes.MISSING_MODEL}", "info": "openAI" }` },
    });
    expect(getEndpointModels).not.toHaveBeenCalled();
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('reports models that could not be loaded', async () => {
    const result = await validateAgentModel({
      agent: { provider: EModelEndpoint.openAI, model: 'gpt-4o' } as Agent,
      getEndpointModels: jest.fn().mockResolvedValue(undefined),
      reportViolation,
    });

    expect(result).toEqual({
      isValid: false,
      error: { message: `{ "type": "${ErrorTypes.MODELS_NOT_LOADED}" }` },
    });
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty catalog', {}],
    ['a catalog without the provider', { [EModelEndpoint.anthropic]: ['claude'] }],
  ])('reports an endpoint whose models are not loaded: %s', async (_label, models) => {
    const result = await validateAgentModel({
      agent: { provider: EModelEndpoint.openAI, model: 'gpt-4o' } as Agent,
      getEndpointModels: catalog(models),
      reportViolation,
    });

    expect(result).toEqual({
      isValid: false,
      error: {
        message: `{ "type": "${ErrorTypes.ENDPOINT_MODELS_NOT_LOADED}", "info": "openAI" }`,
      },
    });
    expect(reportViolation).not.toHaveBeenCalled();
  });

  describe('for an agent that names a runtime', () => {
    const agents = agentsEndpointSchema.parse({
      sdkRuntimes: {
        travel: { a2a: { card: 'https://travel.example/card.json' } },
        module: { module: './runtime.js' },
      },
    });
    const config = { endpoints: { agents } } as unknown as AppConfig;
    const bound = (id: string) =>
      ({
        model: 'retired-model',
        provider: EModelEndpoint.openAI,
        sdk_runtime: { id, protocolVersion: 1 },
      }) as Agent;

    it('needs no model for a remote agent, which never runs it', async () => {
      const getEndpointModels = catalog({ [EModelEndpoint.openAI]: ['gpt-4o'] });
      const agent = bound('travel');
      const result = await validateAgentModel({
        agent,
        config,
        role: 'ADMIN',
        getEndpointModels,
        reportViolation,
      });
      expect(result).toEqual({ isValid: true });
      await expect(
        assertAgentModelAllowed({ agent, config, role: 'ADMIN', getEndpointModels }),
      ).resolves.toBeUndefined();
      expect(getEndpointModels).not.toHaveBeenCalled();
    });

    it.each([
      ['is not configured any more', 'gone', 'ADMIN', 'sdk_runtime_unavailable'],
      ['refuses the role', 'travel', 'USER', 'sdk_runtime_forbidden'],
      ['refuses a caller without a role', 'travel', undefined, 'sdk_runtime_forbidden'],
    ])('fails when what it is bound to %s, even with a valid model', async (_n, id, role, code) => {
      const getEndpointModels = catalog({ [EModelEndpoint.openAI]: ['retired-model'] });
      const params = { agent: bound(id), config, role, getEndpointModels };
      await expect(validateAgentModel(params)).rejects.toMatchObject({ code });
      await expect(assertAgentModelAllowed(params)).rejects.toMatchObject({ code });
      expect(getEndpointModels).not.toHaveBeenCalled();
    });

    it('still checks the model of an agent on an SDK runtime', async () => {
      const getEndpointModels = catalog({ [EModelEndpoint.openAI]: ['gpt-4o'] });
      const params = { agent: bound('module'), config, role: 'ADMIN', getEndpointModels };
      expect((await validateAgentModel(params)).isValid).toBe(false);
      await expect(assertAgentModelAllowed(params)).rejects.toBeInstanceOf(AgentModelPolicyError);
    });
  });

  it('logs one violation and rejects a model outside the endpoint catalog', async () => {
    const result = await validateAgentModel({
      agent: { provider: EModelEndpoint.openAI, model: 'gpt-5' } as Agent,
      getEndpointModels: catalog({ [EModelEndpoint.openAI]: ['gpt-4o'] }),
      reportViolation,
    });

    expect(result).toEqual({
      isValid: false,
      error: {
        message: `{ "type": "${ViolationTypes.ILLEGAL_MODEL_REQUEST}", "info": "openAI|gpt-5" }`,
      },
    });
    expect(reportViolation).toHaveBeenCalledTimes(1);
    expect(reportViolation).toHaveBeenCalledWith(
      ViolationTypes.ILLEGAL_MODEL_REQUEST,
      { type: ViolationTypes.ILLEGAL_MODEL_REQUEST, model: 'gpt-5', endpoint: 'openAI' },
      expect.anything(),
    );
  });

  it('propagates a failure to load models instead of treating it as an empty catalog', async () => {
    await expect(
      validateAgentModel({
        agent: { provider: EModelEndpoint.openAI, model: 'gpt-4o' } as Agent,
        getEndpointModels: jest.fn().mockRejectedValue(new Error('models unavailable')),
        reportViolation,
      }),
    ).rejects.toThrow('models unavailable');
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('reads the catalog under the served name for another spelling of a provider', async () => {
    const result = await validateAgentModel({
      agent: { provider: 'Ollama', model: 'llama3.2' } as Agent,
      getEndpointModels: catalog({ ollama: ['llama3.2'] }),
      reportViolation,
    });

    expect(result).toEqual({ isValid: true });
  });

  it('uses the Google catalog for a Vertex AI agent', async () => {
    const result = await validateAgentModel({
      agent: { provider: Providers.VERTEXAI, model: 'gemini-3.7-flash' } as Agent,
      getEndpointModels: catalog({ [EModelEndpoint.google]: ['gemini-3.7-flash'] }),
      reportViolation,
    });

    expect(result).toEqual({ isValid: true });
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('uses an exact Vertex AI catalog when configured', async () => {
    const result = await validateAgentModel({
      agent: { provider: Providers.VERTEXAI, model: 'custom-vertex-model' } as Agent,
      getEndpointModels: catalog({
        [EModelEndpoint.google]: ['gemini-3.7-flash'],
        [Providers.VERTEXAI]: ['custom-vertex-model'],
      }),
      reportViolation,
    });

    expect(result).toEqual({ isValid: true });
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('rejects a model absent from the shared Google catalog', async () => {
    const result = await validateAgentModel({
      agent: { provider: Providers.VERTEXAI, model: 'gemini-not-available' } as Agent,
      getEndpointModels: catalog({ [EModelEndpoint.google]: ['gemini-3.7-flash'] }),
      reportViolation,
    });

    expect(result.isValid).toBe(false);
    expect(result.error?.message).toContain('illegal_model_request');
    expect(reportViolation).toHaveBeenCalledTimes(1);
  });
});

describe('validateAgentModel — an endpoint with nothing to serve', () => {
  const agent = { id: 'agent-1', model: 'claude-opus-5', provider: 'Claude' } as never;

  const config = (filter: boolean) =>
    ({
      endpoints: {
        [EModelEndpoint.custom]: [
          {
            name: 'Claude',
            apiKey: 'gateway-key',
            baseURL: 'https://gateway.example.com/v1',
            models: { default: ['claude-opus-5'], fetch: true, filter },
          },
        ],
      },
    }) as never;

  it('logs a violation when the endpoint serves models, but not the one asked for', async () => {
    const reportViolation = jest.fn().mockResolvedValue(undefined);

    const result = await validateAgentModel({
      config: config(true),
      agent,
      getEndpointModels: async () => ({ Claude: ['claude-sonnet-5'] }),
      reportViolation,
    });

    expect(reportViolation).toHaveBeenCalledTimes(1);
    expect(result.isValid).toBe(false);
  });

  /* A filtered list goes empty when the gateway stops offering the declared
     models; banning the agent's owner for that is what this guard prevents. */
  it('does not log a violation when a filter-managed endpoint has nothing to serve', async () => {
    const reportViolation = jest.fn().mockResolvedValue(undefined);

    const result = await validateAgentModel({
      config: config(true),
      agent,
      getEndpointModels: async () => ({ Claude: [] }),
      reportViolation,
    });

    expect(reportViolation).not.toHaveBeenCalled();
    expect(result.isValid).toBe(false);
    expect(result.error?.message).toContain(ErrorTypes.ENDPOINT_MODELS_NOT_LOADED);
  });

  it('still logs a violation for an empty endpoint that does not filter', async () => {
    const reportViolation = jest.fn().mockResolvedValue(undefined);

    await validateAgentModel({
      config: config(false),
      agent,
      getEndpointModels: async () => ({ Claude: [] }),
      reportViolation,
    });

    expect(reportViolation).toHaveBeenCalledTimes(1);
  });
});

describe('agent tool-option safety limits', () => {
  const base = { provider: 'openAI', model: 'gpt-4o-mini', tools: [] };
  const options = (names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { approval_mode: 'ask' as const }]));

  test.each([
    ['delimiter-rich key', options(['q' + '_mcp_z'.repeat(4000)])],
    [
      'too many entries',
      options(Array.from({ length: MAX_TOOL_OPTION_ENTRIES + 1 }, (_, i) => `${i}`)),
    ],
    ['aggregate bytes', options(Array.from({ length: 129 }, (_, i) => `${i}`.padEnd(256, 'é')))],
  ])('rejects %s on both create and update', (_label, tool_options) => {
    for (const result of [
      agentCreateSchema.safeParse({ ...base, tool_options }),
      agentUpdateSchema.safeParse({ tool_options }),
    ]) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].path).toEqual(['tool_options']);
    }
  });

  test('accepts the inclusive key, entry and aggregate-byte boundaries', () => {
    for (const tool_options of [
      options(['x'.repeat(MAX_TOOL_OPTION_KEY_LENGTH)]),
      options(
        Array.from({ length: MAX_TOOL_OPTION_ENTRIES }, (_, i) =>
          `${i}`.padStart(MAX_TOOL_OPTION_KEY_BYTES / MAX_TOOL_OPTION_ENTRIES, 'x'),
        ),
      ),
    ]) {
      expect(agentCreateSchema.parse({ ...base, tool_options }).tool_options).toEqual(tool_options);
      expect(agentUpdateSchema.parse({ tool_options }).tool_options).toEqual(tool_options);
    }
  });
});

describe('bindViolationReporter', () => {
  it('logs a violation against the request and response it was bound to', async () => {
    const req = {} as Request<unknown, unknown, unknown>;
    const res = {} as Response;
    const logViolation = jest.fn().mockResolvedValue(undefined);
    const report = bindViolationReporter(req, res, logViolation);

    await report('illegal_model_request', { model: 'gpt-5' }, 2);

    expect(logViolation).toHaveBeenCalledWith(
      req,
      res,
      'illegal_model_request',
      { model: 'gpt-5' },
      2,
    );
  });
});

describe('agentCreateSchema avatar validation', () => {
  const base = { provider: 'openAI', model: 'gpt-4o-mini', tools: [] };

  test.each(['s3', 'azure_blob', 'cloudfront', 'firebase'])(
    'rejects a rewritten /images/ path when source is %s',
    (source) => {
      const result = agentCreateSchema.safeParse({
        ...base,
        avatar: { filepath: '/images/65cfb246f7ecadb8b1e8036c/agent-1-avatar-123.png', source },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toEqual(['avatar', 'filepath']);
      }
    },
  );

  test('accepts http(s) remote avatars and local /images/ paths on create, and echoed avatars on update', () => {
    expect(
      agentCreateSchema.safeParse({
        ...base,
        avatar: {
          filepath: 'https://bucket.s3.us-east-1.amazonaws.com/avatars/u/a.png',
          source: 's3',
        },
      }).success,
    ).toBe(true);
    expect(
      agentCreateSchema.safeParse({
        ...base,
        avatar: {
          filepath: '/images/65cfb246f7ecadb8b1e8036c/agent-1-avatar-123.png',
          source: 'local',
        },
      }).success,
    ).toBe(true);
    expect(
      agentUpdateSchema.safeParse({
        avatar: {
          filepath: '/images/65cfb246f7ecadb8b1e8036c/agent-1-avatar-123.png',
          source: 's3',
        },
      }).success,
    ).toBe(true);
  });
});
